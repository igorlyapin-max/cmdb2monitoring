using Cmdb2Monitoring.Http;

namespace ZabbixRequests2Api.Logging;

// The shared handler's formatted messages and exceptions include the original URI.
internal sealed class SafeResilienceLogger(ILogger<HttpClientResilienceHandler> logger)
    : ILogger<HttpClientResilienceHandler>
{
    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

    public bool IsEnabled(LogLevel logLevel) => logger.IsEnabled(logLevel);

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
        Func<TState, Exception?, string> formatter)
    {
        if (!IsEnabled(logLevel)) return;

        var fields = state as IEnumerable<KeyValuePair<string, object?>>;
        object? Field(string key) => fields?.FirstOrDefault(pair => pair.Key == key).Value;
        if (Field("CircuitOpenUntil") is DateTimeOffset until)
        {
            logger.Log(logLevel, eventId, "Zabbix HTTP circuit breaker opened until {CircuitOpenUntil}", until);
            return;
        }

        logger.Log(logLevel, eventId,
            "Zabbix HTTP retry: status {StatusCode}, exception {ExceptionType}, attempt {Attempt}/{MaxAttempts}, delay {DelayMs} ms",
            Field("StatusCode") as int?, exception?.GetType().Name, Field("Attempt") as int?,
            Field("MaxAttempts") as int?, Field("DelayMs") as double?);
    }
}
