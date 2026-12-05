using System.Globalization;
using System.Net.Http.Json;
using System.Text.Json;
using TooMuch.Core;

namespace TooMuch.Client;

public sealed class AgentConfig
{
    public string ServerUrl { get; set; } = "http://raspberrypi.local:3020";
    public string DeviceId { get; set; } = "";
    public string Token { get; set; } = "";
    public string ChildSid { get; set; } = "";
    public string DataDir { get; set; } = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "TooMuch");
}

/// <summary>
/// Server sync (config poll, heartbeat) and the local policy and usage cache.
/// The service decides how often to call it and does the enforcement.
/// </summary>
public sealed class Agent : IDisposable
{
    private readonly HttpClient _http;
    private readonly AgentConfig _cfg;
    private readonly Func<DateTime> utcNow;
    private readonly Action<Exception>? logPersistenceError;
    private static readonly JsonSerializerOptions Json = new() { PropertyNameCaseInsensitive = true };
    private static readonly string ClientVersion = GetClientVersion();

    public Policy Policy { get; private set; } = new();
    public double ActiveSeconds { get; private set; }
    public int ActiveMinToday => (int)(ActiveSeconds / 60);
    public bool HasPolicy => Policy.DeviceId == _cfg.DeviceId && Policy.Days.Count == 7;
    public DateTime LocalNow => TimeZoneInfo.ConvertTimeFromUtc(utcNow(),
        TimeZoneInfo.FindSystemTimeZoneById(Policy.TimeZone));
    public string TodayKey { get; private set; } = "";
    private bool usageSynced;
    // Day and total of the last successful usage write.
    private string? savedKey;
    private double savedSeconds;
    // Finished days are resent until the server has them, then their files are deleted.
    private const int ResendDays = 7;

    public Agent(AgentConfig cfg, Func<DateTime>? utcNow = null, Action<Exception>? logPersistenceError = null,
        HttpMessageHandler? httpHandler = null)
    {
        _cfg = cfg;
        _http = httpHandler is null ? new HttpClient() : new HttpClient(httpHandler);
        _http.Timeout = TimeSpan.FromSeconds(10);
        this.utcNow = utcNow ?? (() => DateTime.UtcNow);
        this.logPersistenceError = logPersistenceError;
        Directory.CreateDirectory(_cfg.DataDir);
        LoadCache();
    }

    private static string GetClientVersion()
    {
        var version = typeof(Agent).Assembly.GetName().Version;
        return version is null ? "unknown" : $"{version.Major}.{version.Minor}.{Math.Max(version.Build, 0)}";
    }

    public static string DateKey(DateTime d) => d.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);

    private string PolicyPath => Path.Combine(_cfg.DataDir, "policy.json");
    private string UsagePath(string date) => Path.Combine(_cfg.DataDir, $"usage-{date}.json");

    private void LoadCache()
    {
        try
        {
            if (File.Exists(PolicyPath))
            {
                var cached = JsonSerializer.Deserialize<Policy>(File.ReadAllText(PolicyPath), Json);
                PolicyValidator.Validate(cached, _cfg.DeviceId);
                Policy = cached!;
            }
        }
        catch (Exception ex) when (ex is JsonException or InvalidDataException or IOException or UnauthorizedAccessException)
        {
            // Keep the empty fail-closed policy when the cache cannot be trusted.
            logPersistenceError?.Invoke(ex);
        }
        TodayKey = DateKey(LocalNow);
        ReloadUsage();
    }

    private void SavePolicy()
    {
        var tmp = PolicyPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(Policy));
        File.Move(tmp, PolicyPath, overwrite: true);
    }

    private void SaveUsage()
    {
        try
        {
            var tmp = UsagePath(TodayKey) + ".tmp";
            using (var file = new FileStream(tmp, FileMode.Create, FileAccess.Write))
            {
                JsonSerializer.Serialize(file, new { active_min = ActiveMinToday, active_seconds = ActiveSeconds });
                // Data must reach disk before the rename, or a power cut can leave an empty file.
                file.Flush(flushToDisk: true);
            }
            File.Move(tmp, UsagePath(TodayKey), overwrite: true);
            savedKey = TodayKey;
            savedSeconds = ActiveSeconds;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Accounting and day rollover must proceed even when storage is unavailable.
            // A later successful write persists the cumulative in-memory total.
            logPersistenceError?.Invoke(ex);
        }
    }

    public void TickDayRollover()
    {
        var key = DateKey(LocalNow);
        if (key != TodayKey)
        {
            SaveUsage();
            TodayKey = key;
            ActiveSeconds = 0;
            ReloadUsage();
        }
        // The local usage file can be lost (power cut, corruption); never count below the server.
        var policy = Policy;
        if (policy.DailyBonusDate == TodayKey && policy.TodayActiveMin * 60d > ActiveSeconds)
        {
            ActiveSeconds = policy.TodayActiveMin * 60d;
            SaveUsage();
        }
    }

    /// <summary>
    /// Read persisted usage, including minute-only files from older clients.
    /// Only the service writes usage. Never reduce the in-memory counter.
    /// </summary>
    public void ReloadUsage()
    {
        if (ReadSeconds(UsagePath(TodayKey)) is { } seconds) ActiveSeconds = Math.Max(ActiveSeconds, seconds);
    }

    private static double? ReadSeconds(string path)
    {
        try
        {
            if (File.Exists(path) && JsonSerializer.Deserialize<Dictionary<string, double>>(File.ReadAllText(path)) is { } m)
            {
                var seconds = m.TryGetValue("active_seconds", out var s) ? s : m.GetValueOrDefault("active_min") * 60;
                if (double.IsFinite(seconds) && seconds >= 0) return seconds;
            }
        }
        catch { }
        return null;
    }

    public void AddSeconds(double seconds)
    {
        if (!double.IsFinite(seconds) || seconds < 0) throw new ArgumentOutOfRangeException(nameof(seconds));
        ActiveSeconds += seconds;
        // Write every 30 counted seconds, not every tick: a crash or power cut loses at most that.
        if (savedKey != TodayKey || ActiveSeconds - savedSeconds >= 30) SaveUsage();
    }

    public async Task<bool> PollConfigAsync(CancellationToken ct)
    {
        // Until server usage has been merged once, request a full reply (v=0 never matches).
        var version = usageSynced ? Policy.Version : 0;
        var url = $"{_cfg.ServerUrl.TrimEnd('/')}/api/config/{_cfg.DeviceId}?v={version}&tz={Uri.EscapeDataString(Policy.TimeZone)}&date={Uri.EscapeDataString(TodayKey)}";
        using var req = new HttpRequestMessage(HttpMethod.Get, url);
        req.Headers.Add("X-Device-Token", _cfg.Token);
        using var res = await _http.SendAsync(req, ct);
        if (res.StatusCode == System.Net.HttpStatusCode.NotModified) return false;
        if (res.StatusCode == System.Net.HttpStatusCode.Unauthorized) throw new UnauthorizedAccessException("bad device token");
        res.EnsureSuccessStatusCode();
        var p = await res.Content.ReadFromJsonAsync<Policy>(Json, ct);
        PolicyValidator.Validate(p, _cfg.DeviceId);
        Policy = p!;
        SavePolicy();
        // Merged by TickDayRollover on the service loop, the only usage writer.
        usageSynced = true;
        return true;
    }

    public async Task SendHeartbeatAsync(bool locked, bool counting, CancellationToken ct, string? notCounting = null)
    {
        var today = TodayKey;
        await PostHeartbeatAsync(today, ActiveMinToday, locked, counting, notCounting, ct);
        // Days that ended while the server was unreachable. The server keeps the
        // highest total, so sending a day twice is harmless. yyyy-MM-dd keys sort as dates.
        var oldest = DateKey(DateTime.ParseExact(today, "yyyy-MM-dd", CultureInfo.InvariantCulture).AddDays(-ResendDays));
        foreach (var path in Directory.GetFiles(_cfg.DataDir, "usage-*.json"))
        {
            var date = Path.GetFileNameWithoutExtension(path)["usage-".Length..];
            if (!DateOnly.TryParseExact(date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _)
                || string.CompareOrdinal(date, today) >= 0) continue;
            // Older days are no longer shown in the panel: just delete them.
            if (string.CompareOrdinal(date, oldest) >= 0 && ReadSeconds(path) is { } seconds)
                await PostHeartbeatAsync(date, (int)(seconds / 60), locked, counting, notCounting, ct);
            File.Delete(path);
        }
    }

    private async Task PostHeartbeatAsync(string date, int activeMin, bool locked, bool counting, string? notCounting, CancellationToken ct)
    {
        var url = $"{_cfg.ServerUrl.TrimEnd('/')}/api/heartbeat";
        using var req = new HttpRequestMessage(HttpMethod.Post, url);
        req.Headers.Add("X-Device-Token", _cfg.Token);
        req.Content = JsonContent.Create(new { device_id = _cfg.DeviceId, date, active_min = (double)activeMin, locked, counting, not_counting = notCounting, client_version = ClientVersion });
        using var res = await _http.SendAsync(req, ct);
        res.EnsureSuccessStatusCode();
    }

    public void Dispose()
    {
        // Persist the tail that AddSeconds has not written yet.
        if (ActiveSeconds > 0 && (savedKey != TodayKey || ActiveSeconds != savedSeconds)) SaveUsage();
        _http.Dispose();
    }
}
