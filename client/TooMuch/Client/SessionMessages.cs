using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;
using TooMuch.Core;

namespace TooMuch.Client;

internal sealed class SessionMessages
{
    private readonly AgentConfig config;
    private readonly Action<Exception> log;
    // Shared by warnings and parent messages: never display overlapping dialogs.
    private Task presentation = Task.CompletedTask;
    private DateTime nextPoll;
    private readonly HashSet<string> warned;
    private readonly HashSet<string> confirmed;
    private readonly HashSet<string> attempted = new();
    private readonly HttpClient http;
    private readonly Func<IReadOnlyList<int>> unlockedSessions;
    private readonly Func<int, string, string, uint, bool> showMessage;
    private string WarningFile => Path.Combine(config.DataDir, "warnings.json");
    private string ConfirmedFile => Path.Combine(config.DataDir, "confirmed-messages.json");
    internal Task Presentation => presentation;

    public SessionMessages(AgentConfig config, Action<Exception> log,
        Func<IReadOnlyList<int>>? unlockedSessions = null,
        Func<int, string, string, uint, bool>? showMessage = null,
        HttpMessageHandler? httpHandler = null)
    {
        this.config = config;
        this.log = log;
        this.unlockedSessions = unlockedSessions ?? (() => SessionGuard.UnlockedSessions(config.ChildSid, log));
        this.showMessage = showMessage ?? SessionGuard.ShowMessage;
        http = httpHandler is null ? new HttpClient() : new HttpClient(httpHandler);
        http.Timeout = TimeSpan.FromSeconds(10);
        http.DefaultRequestHeaders.Add("X-Device-Token", config.Token);
        warned = Read(WarningFile);
        confirmed = Read(ConfirmedFile);
    }

    private HashSet<string> Read(string file)
    {
        try { return File.Exists(file) ? JsonSerializer.Deserialize<HashSet<string>>(File.ReadAllText(file)) ?? new() : new(); }
        catch (Exception ex) { log(ex); return new(); }
    }
    private static void Save(string file, HashSet<string> values)
    {
        var tmp = file + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(values));
        File.Move(tmp, file, true);
    }

    public void Tick(Agent agent, IReadOnlyList<int> sessions, CancellationToken ct)
    {
        if (sessions.Count == 0 || !presentation.IsCompleted) return;
        var alert = TimeWarning.Evaluate(agent.Policy, agent.LocalNow, agent.ActiveSeconds);
        if (alert != null && !warned.Contains(alert.Key))
        {
            var session = sessions[0];
            presentation = Task.Run(() => {
                try
                {
                    if (ct.IsCancellationRequested || !unlockedSessions().Contains(session)) return;
                    var unit = alert.Minutes == 1 ? "minute" : "minutes";
                    showMessage(session, "Time remaining",
                        $"You have {alert.Minutes} {unit} remaining.\nYour session will be disconnected when your time expires. Save your work.", 60);
                    warned.RemoveWhere(k => !k.StartsWith(agent.TodayKey + ":", StringComparison.Ordinal));
                    warned.Add(alert.Key);
                    Save(WarningFile, warned);
                }
                catch (Exception ex) { log(ex); }
            });
            return;
        }
        if (DateTime.UtcNow >= nextPoll)
        {
            nextPoll = DateTime.UtcNow.AddSeconds(10);
            presentation = Task.Run(() => Receive(ct));
        }
    }

    private sealed class Envelope { public List<Message> Messages { get; set; } = new(); }
    private sealed class Message
    {
        public string Id { get; set; } = "";
        public string Text { get; set; } = "";
        [JsonPropertyName("expires_at")] public DateTimeOffset ExpiresAt { get; set; }
    }
    private async Task Receive(CancellationToken ct)
    {
        try
        {
            var url = $"{config.ServerUrl.TrimEnd('/')}/api/devices/{Uri.EscapeDataString(config.DeviceId)}/messages";
            var envelope = await http.GetFromJsonAsync<Envelope>(url, ct);
            var pending = envelope?.Messages ?? new();
            attempted.IntersectWith(pending.Select(m => m.Id));
            foreach (var message in pending)
            {
                if (ct.IsCancellationRequested) return;
                if (confirmed.Contains(message.Id)) { await Ack("confirmed"); continue; }
                if (attempted.Contains(message.Id)) continue;
                var sessions = unlockedSessions();
                var remaining = (message.ExpiresAt - DateTimeOffset.UtcNow).TotalSeconds;
                if (sessions.Count == 0 || remaining < 1) return;
                await Ack("delivered");
                // Recheck after HTTP: the child may have locked or left the session.
                if (!unlockedSessions().Contains(sessions[0])) return;
                remaining = (message.ExpiresAt - DateTimeOffset.UtcNow).TotalSeconds;
                if (remaining < 1) continue;
                var ok = showMessage(sessions[0], "Message from parent", message.Text,
                    (uint)Math.Clamp(remaining, 1, 60));
                attempted.Add(message.Id);
                if (ok)
                {
                    confirmed.Add(message.Id);
                    if (confirmed.Count > 200) confirmed.RemoveWhere(id => !pending.Any(m => m.Id == id));
                    Save(ConfirmedFile, confirmed);
                    await Ack("confirmed");
                }
                // One dialog per poll leaves room for automatic time warnings.
                break;

                async Task Ack(string status)
                {
                    using var response = await http.PostAsJsonAsync($"{url}/{message.Id}", new { status }, ct);
                    response.EnsureSuccessStatusCode();
                }
            }
        }
        catch (Exception ex) { if (!ct.IsCancellationRequested) log(ex); }
    }
}
