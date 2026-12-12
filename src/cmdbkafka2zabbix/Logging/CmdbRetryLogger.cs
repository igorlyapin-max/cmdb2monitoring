using Cmdb2Monitoring.Http;

namespace CmdbKafka2Zabbix.Logging;

// CMDBuild URLs contain card identifiers and binding filters. Never forward
// the shared handler's original state, formatted message or exception.
internal sealed class CmdbRetryLogger(ILogger<HttpClientResilienceHandler> logger)
    : ILogger<HttpClientResilienceHandler>
{
    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
    public bool IsEnabled(LogLevel logLevel) => logger.IsEnabled(logLevel);

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
        Func<TState, Exception?, string> formatter)
    {
        var fields = state as IEnumerable<KeyValuePair<string, object?>>;
        object? Value(string key) => fields?.FirstOrDefault(pair => pair.Key == key).Value;
        if (Value("CircuitOpenUntil") is DateTimeOffset until)
            logger.Log(logLevel, eventId, "CMDBuild HTTP circuit open until {CircuitOpenUntil}", until);
        else
            logger.Log(logLevel, eventId,
                "CMDBuild HTTP retry: status {StatusCode}, error {ErrorType}, attempt {Attempt}/{MaxAttempts}, delay {DelayMs} ms",
                Value("StatusCode") as int?, exception?.GetType().Name, Value("Attempt") as int?,
                Value("MaxAttempts") as int?, Value("DelayMs") as double?);
    }
}
