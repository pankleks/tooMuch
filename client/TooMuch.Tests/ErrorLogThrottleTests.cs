using TooMuch.Client;
using Xunit;

namespace TooMuch.Tests;

public class ErrorLogThrottleTests
{
    [Fact]
    public void Same_Error_Is_Logged_At_Most_Once_An_Hour()
    {
        var throttle = new ErrorLogThrottle();
        var offline = new HttpRequestException("No such host is known. (server:3020)");
        var start = TimeSpan.FromHours(5);

        Assert.True(throttle.ShouldLog(offline, start));
        Assert.False(throttle.ShouldLog(new HttpRequestException(offline.Message), start + TimeSpan.FromSeconds(15)));
        Assert.True(throttle.ShouldLog(new UnauthorizedAccessException("bad device token"), start + TimeSpan.FromSeconds(30)));
        Assert.False(throttle.ShouldLog(offline, start + TimeSpan.FromMinutes(59)));
        Assert.True(throttle.ShouldLog(offline, start + TimeSpan.FromHours(1)));
    }
}
