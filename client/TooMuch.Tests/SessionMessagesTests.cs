using System.Net;
using System.Text;
using System.Text.Json;
using TooMuch.Client;
using TooMuch.Core;
using Xunit;

namespace TooMuch.Tests;

public class SessionMessagesTests
{
    private static readonly DateTime Saturday = new(2026, 10, 3, 12, 0, 0, DateTimeKind.Utc);

    [Fact]
    public async Task Time_Warning_Is_Shown_Once_Even_After_Restart()
    {
        var dir = NewDir();
        var shown = new List<string>();
        var errors = new List<Exception>();
        var handler = new ServerHandler(messagesJson: """{"messages":[]}""");
        try
        {
            var cfg = Cfg(dir);
            using var agent = new Agent(cfg, () => Saturday);
            agent.Policy.Days["6"] = new DayConfig { LimitMin = 10 };
            agent.AddSeconds(5 * 60);

            var messages = New(cfg, errors, shown, handler);
            await Tick(messages, agent);
            Assert.Single(shown);
            Assert.StartsWith("You have 5 minutes remaining.", shown[0]);

            await Tick(messages, agent); // Next tick polls parent messages instead.
            await Tick(New(cfg, errors, shown, handler), agent); // Restarted service.
            Assert.Single(shown);
            Assert.Empty(errors);
        }
        finally { Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task Parent_Message_Is_Confirmed_And_Not_Shown_Again_After_Restart()
    {
        var dir = NewDir();
        var shown = new List<string>();
        var errors = new List<Exception>();
        var expires = DateTimeOffset.UtcNow.AddMinutes(10).ToString("O");
        var handler = new ServerHandler(
            messagesJson: $$"""{"messages":[{"id":"m1","text":"Dinner is ready","expires_at":"{{expires}}"}]}""");
        try
        {
            var cfg = Cfg(dir);
            using var agent = new Agent(cfg, () => Saturday);

            await Tick(New(cfg, errors, shown, handler), agent);
            Assert.Equal(new[] { "Dinner is ready" }, shown);
            Assert.Equal(new[] { "delivered", "confirmed" }, handler.Acks);

            // The server still lists it (e.g. the ack was lost): re-ack, never show again.
            await Tick(New(cfg, errors, shown, handler), agent);
            Assert.Single(shown);
            Assert.Equal(new[] { "delivered", "confirmed", "confirmed" }, handler.Acks);
            Assert.Empty(errors);
        }
        finally { Directory.Delete(dir, true); }
    }

    private static string NewDir()
    {
        var dir = Path.Combine(Path.GetTempPath(), "tm-messages-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static AgentConfig Cfg(string dir) =>
        new() { DeviceId = "child", Token = "t", DataDir = dir, ServerUrl = "http://example.test" };

    private static SessionMessages New(AgentConfig cfg, List<Exception> errors, List<string> shown, HttpMessageHandler handler) =>
        new(cfg, errors.Add, () => new[] { 1 }, (_, _, text, _) => { shown.Add(text); return true; }, handler);

    private static async Task Tick(SessionMessages messages, Agent agent)
    {
        messages.Tick(agent, new[] { 1 }, CancellationToken.None);
        await messages.Presentation;
    }

    private sealed class ServerHandler(string messagesJson) : HttpMessageHandler
    {
        public List<string> Acks { get; } = new();

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (request.Method == HttpMethod.Get)
                return new HttpResponseMessage(HttpStatusCode.OK)
                    { Content = new StringContent(messagesJson, Encoding.UTF8, "application/json") };
            using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            Acks.Add(body.RootElement.GetProperty("status").GetString()!);
            return new HttpResponseMessage(HttpStatusCode.OK);
        }
    }
}
