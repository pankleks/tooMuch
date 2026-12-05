using System.Diagnostics;
using System.ServiceProcess;
using TooMuch.Core;

namespace TooMuch.Client;

internal sealed class AgentService : ServiceBase
{
    private CancellationTokenSource? stop;
    private Task? worker;
    private int resetClock;
    private int resumed;

    public AgentService()
    {
        ServiceName = "TooMuch";
        CanHandlePowerEvent = true;
        CanHandleSessionChangeEvent = true;
        CanShutdown = true;
    }

    protected override void OnStart(string[] args)
    {
        var config = Program.LoadConfig();
        stop = new CancellationTokenSource();
        worker = Task.Run(() => Run(config, stop.Token));
    }

    protected override void OnStop()
    {
        stop?.Cancel();
        if (worker != null && !worker.Wait(TimeSpan.FromSeconds(15)))
            throw new System.TimeoutException("Service worker did not stop.");
        stop?.Dispose();
    }
    protected override void OnShutdown() => OnStop();
    protected override bool OnPowerEvent(PowerBroadcastStatus status)
    {
        Interlocked.Exchange(ref resetClock, 1);
        if (status is PowerBroadcastStatus.ResumeAutomatic or PowerBroadcastStatus.ResumeSuspend
            or PowerBroadcastStatus.ResumeCritical) Interlocked.Exchange(ref resumed, 1);
        return true;
    }
    protected override void OnSessionChange(SessionChangeDescription change)
    { Interlocked.Exchange(ref resetClock, 1); }

    private readonly ErrorLogThrottle logThrottle = new();

    private void Log(Exception error)
    {
        if (!logThrottle.ShouldLog(error, TimeSpan.FromMilliseconds(Environment.TickCount64))) return;
        try { EventLog.WriteEntry(error.ToString(), EventLogEntryType.Error); } catch { }
    }

    private async Task Run(AgentConfig config, CancellationToken ct)
    {
        try
        {
            using var agent = new Agent(config, logPersistenceError: Log);
            // Do not disconnect a freshly installed child session because the
            // empty in-memory policy evaluates fail-closed before first poll.
            // If the network is unavailable, Poll returns after timeout and
            // the normal fail-closed enforcement uses whatever policy exists.
            if (!agent.HasPolicy) await Poll(agent, ct);
            var messages = new SessionMessages(config, Log);
            var publishedStatus = new StatusSnapshotStore();
            var pipeServer = Task.Run(() => StatusPipe.Serve(config.ChildSid, publishedStatus.Read, Log, ct));
            var clock = new UsageClock();
            var blockedSleep = new BlockedSleep();
            var watch = Stopwatch.StartNew();
            Task network = Task.CompletedTask;
            var nextPoll = TimeSpan.Zero;
            var nextBeat = TimeSpan.Zero;
            while (!ct.IsCancellationRequested)
            {
                // Enumeration failure is fatal: let SCM recovery restart the service
                // instead of silently skipping enforcement forever. Per-session errors
                // are isolated by ScanSessions; only verified child sessions are targeted.
                var sessionScan = SessionGuard.ScanSessions(config.ChildSid, Log);
                try
                {
                    if (Interlocked.Exchange(ref resetClock, 0) != 0) clock.Reset();
                    if (Interlocked.Exchange(ref resumed, 0) != 0) blockedSleep.RestartDelay(watch.Elapsed);
                    var oldDay = agent.TodayKey;
                    agent.TickDayRollover();
                    if (oldDay != agent.TodayKey) clock.Reset();
                    var sessions = sessionScan.Unlocked;
                    var activeSessions = sessions.Any(id => SessionGuard.IsCountingSession(id,
                        agent.Policy.CountOnlyActive, agent.Policy.IdleThresholdSec, Log));
                    var (decision, counting) = UsageAccounting.Tick(agent, clock, watch.Elapsed, activeSessions);
                    var notCounting = UsageAccounting.NotCountingReason(counting, decision,
                        sessionScan.ActiveChild.Count, sessions.Count);
                    publishedStatus.Publish(ChildStatus.Create(agent.Policy, agent.LocalNow, agent.ActiveSeconds, DateTimeOffset.UtcNow));
                    var disconnectedChild = false;
                    if (decision.State == State.Locked)
                    {
                        foreach (var session in sessionScan.ActiveChild)
                        {
                            try { SessionGuard.Disconnect(session); disconnectedChild = true; }
                            catch (Exception ex) { Log(ex); }
                        }
                    }
                    else messages.Tick(agent, sessions, ct);

                    blockedSleep.Tick(watch.Elapsed, decision.State == State.Locked,
                        disconnectedChild, SystemSleep.Sleep, Log);

                    // HTTP cannot delay session enforcement. Only one network operation at a time.
                    if (network.IsCompleted)
                    {
                        if (watch.Elapsed >= nextPoll)
                        {
                            nextPoll = watch.Elapsed + TimeSpan.FromSeconds(15);
                            network = Poll(agent, ct);
                        }
                        else if (watch.Elapsed >= nextBeat)
                        {
                            nextBeat = watch.Elapsed + TimeSpan.FromSeconds(30);
                            network = Beat(agent, decision.State == State.Locked, counting, notCounting, ct);
                        }
                    }
                }
                catch (Exception ex) { clock.Reset(); Log(ex); }
                try { await Task.Delay(1000, ct); }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            }
            await network;
            await pipeServer;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (Exception ex)
        {
            Log(ex);
            // Nonzero termination lets SCM recovery restart a failed worker.
            Environment.Exit(1);
        }
    }

    private async Task Poll(Agent agent, CancellationToken ct)
    { try { await agent.PollConfigAsync(ct); } catch (Exception ex) { if (!ct.IsCancellationRequested) Log(ex); } }
    private async Task Beat(Agent agent, bool locked, bool counting, string? notCounting, CancellationToken ct)
    { try { await agent.SendHeartbeatAsync(locked, counting, ct, notCounting); } catch (Exception ex) { if (!ct.IsCancellationRequested) Log(ex); } }
}

// An offline PC fails the same requests every few seconds. Write each distinct
// error to the Event Log at most once an hour so it does not push out other entries.
internal sealed class ErrorLogThrottle
{
    private static readonly TimeSpan Window = TimeSpan.FromHours(1);
    private readonly Dictionary<string, TimeSpan> lastLogged = new();

    // Called from the service loop, network tasks and the pipe server.
    public bool ShouldLog(Exception error, TimeSpan now)
    {
        var key = error.GetType().FullName + ": " + error.Message;
        lock (lastLogged)
        {
            if (lastLogged.TryGetValue(key, out var at) && now - at < Window) return false;
            if (lastLogged.Count >= 100) lastLogged.Clear();
            lastLogged[key] = now;
            return true;
        }
    }
}
