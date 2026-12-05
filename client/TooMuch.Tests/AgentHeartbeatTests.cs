using System.Net;
using System.Text.Json;
using TooMuch.Client;
using TooMuch.Core;
using Xunit;

namespace TooMuch.Tests;

public class AgentHeartbeatTests
{
    [Fact]
    public async Task SendHeartbeat_Includes_Assembly_Version()
    {
        var dir = Path.Combine(Path.GetTempPath(), "tm-test-" + Guid.NewGuid().ToString("N"));
        var handler = new CaptureHandler();
        try
        {
            using var agent = new Agent(new AgentConfig
            {
                ServerUrl = "http://example.test",
                DeviceId = "test-device",
                Token = "test-token",
                DataDir = dir,
            }, httpHandler: handler);

            await agent.SendHeartbeatAsync(locked: false, counting: true, ct: CancellationToken.None);

            using var payload = JsonDocument.Parse(handler.Body!);
            var assemblyVersion = typeof(Agent).Assembly.GetName().Version!;
            Assert.Equal($"{assemblyVersion.Major}.{assemblyVersion.Minor}.{Math.Max(assemblyVersion.Build, 0)}",
                payload.RootElement.GetProperty("client_version").GetString());
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Theory]
    [InlineData(true, State.Ok, 1, 1, null)]
    [InlineData(false, State.Locked, 1, 0, "blocked")]
    [InlineData(false, State.Ok, 0, 0, "no_child_session")] // e.g. the child uses another account
    [InlineData(false, State.Ok, 1, 0, "locked")]
    [InlineData(false, State.Ok, 1, 1, "idle")]
    public void Not_Counting_Reason_Explains_A_Yellow_Device(bool counting, State state, int childSessions,
        int unlockedSessions, string? expected)
    {
        var decision = new Decision(state, Reason.None, 0, "");
        Assert.Equal(expected, UsageAccounting.NotCountingReason(counting, decision, childSessions, unlockedSessions));
    }

    [Fact]
    public async Task SendHeartbeat_Includes_Not_Counting_Reason()
    {
        var dir = Path.Combine(Path.GetTempPath(), "tm-test-" + Guid.NewGuid().ToString("N"));
        var handler = new CaptureHandler();
        try
        {
            using var agent = new Agent(new AgentConfig { ServerUrl = "http://example.test", DeviceId = "d", Token = "t", DataDir = dir },
                httpHandler: handler);
            await agent.SendHeartbeatAsync(false, false, CancellationToken.None, "no_child_session");
            using (var payload = JsonDocument.Parse(handler.Body!))
                Assert.Equal("no_child_session", payload.RootElement.GetProperty("not_counting").GetString());
            await agent.SendHeartbeatAsync(false, true, CancellationToken.None);
            using (var payload = JsonDocument.Parse(handler.Body!))
                Assert.Equal(JsonValueKind.Null, payload.RootElement.GetProperty("not_counting").ValueKind);
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public async Task Finished_Days_Are_Sent_Once_And_Old_Files_Deleted()
    {
        var dir = Path.Combine(Path.GetTempPath(), "tm-test-" + Guid.NewGuid().ToString("N"));
        var handler = new CaptureHandler();
        // 12:00 UTC on Sunday 2026-10-04 is the same date in Europe/Warsaw.
        var now = new DateTime(2026, 10, 4, 12, 0, 0, DateTimeKind.Utc);
        try
        {
            Directory.CreateDirectory(dir);
            // Saturday ended offline; a file from three weeks ago is too old to matter.
            File.WriteAllText(Path.Combine(dir, "usage-2026-10-03.json"), """{"active_min":90,"active_seconds":5430}""");
            File.WriteAllText(Path.Combine(dir, "usage-2026-09-13.json"), """{"active_min":30,"active_seconds":1800}""");
            using var agent = new Agent(new AgentConfig { ServerUrl = "http://example.test", DeviceId = "d", Token = "t", DataDir = dir },
                () => now, httpHandler: handler);
            agent.AddSeconds(120);

            await agent.SendHeartbeatAsync(locked: false, counting: true, ct: CancellationToken.None);
            Assert.Equal(new[] { ("2026-10-04", 2), ("2026-10-03", 90) }, handler.Beats);
            Assert.Equal(new[] { "usage-2026-10-04.json" }, Directory.GetFiles(dir, "usage-*.json").Select(f => Path.GetFileName(f)));

            await agent.SendHeartbeatAsync(locked: false, counting: true, ct: CancellationToken.None);
            Assert.Equal(3, handler.Beats.Count); // Saturday is not sent again.

            // While the server is unreachable, the finished day stays on disk for the next try.
            File.WriteAllText(Path.Combine(dir, "usage-2026-10-03.json"), """{"active_min":90}""");
            handler.Fail = true;
            await Assert.ThrowsAsync<HttpRequestException>(() => agent.SendHeartbeatAsync(false, true, CancellationToken.None));
            Assert.True(File.Exists(Path.Combine(dir, "usage-2026-10-03.json")));
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    private sealed class CaptureHandler : HttpMessageHandler
    {
        public string? Body { get; private set; }
        public List<(string Date, int Minutes)> Beats { get; } = new();
        public bool Fail { get; set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (Fail) return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
            Body = await request.Content!.ReadAsStringAsync(cancellationToken);
            using var payload = JsonDocument.Parse(Body);
            Beats.Add((payload.RootElement.GetProperty("date").GetString()!,
                (int)payload.RootElement.GetProperty("active_min").GetDouble()));
            return new HttpResponseMessage(HttpStatusCode.OK);
        }
    }
}
