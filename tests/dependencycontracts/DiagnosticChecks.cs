using System.Net;
using Cmdb2Monitoring.Http;
using Cmdb2Monitoring.Logging;
using CmdbKafka2Zabbix.Configuration;
using CmdbKafka2Zabbix.Conversion;
using CmdbKafka2Zabbix.Logging;
using CmdbKafka2Zabbix.Rules;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

static class DiagnosticChecks
{
    public static async Task Redaction()
    {
        foreach (var level in new[] { "Basic", "Verbose" })
        {
            var capture = new Capture();
            using var logs = LoggerFactory.Create(builder => builder.SetMinimumLevel(LogLevel.Trace).AddProvider(capture));
            var debug = new ExtendedDebugLoggingOptions { Enabled = true, Level = level };
            var options = Options.Create(new CmdbuildOptions
            {
                BaseUrl = "https://cmdb.invalid", Username = "private-user", Password = "private-password"
            });
            var retry = new HttpClientResilienceHandler(
                new HttpClientResilienceOptions { BaseDelayMs = 0, MaxRetryAttempts = 2 },
                new CmdbRetryLogger(logs.CreateLogger<HttpClientResilienceHandler>())) { InnerHandler = new FakeHttp() };
            using var http = new HttpClient(retry);
            var resolver = new CmdbSourceFieldResolver(http, options, Options.Create(debug),
                logs.CreateLogger<CmdbSourceFieldResolver>());
            var rules = new ConversionRulesDocument
            {
                Source = new() { Fields = new()
                {
                    ["level"] = new() { Source = "raw", Type = "lookup", LookupType = "private-lookup" },
                    ["broken"] = new() { Source = "raw", Type = "lookup", LookupType = "private-broken" },
                    ["relation"] = new() { CmdbPath = "Server.{domain:Office}.Name" }
                } }
            };
            var source = new CmdbEventReader().Read(
                """{"entityType":"Server","entityId":"private-id","payload":{"raw":"private-input"}}""", rules);
            var result = await resolver.ResolveAsync(source, rules, default);
            var bindings = new CmdbZabbixHostBindingResolver(http, options, logs.CreateLogger<CmdbZabbixHostBindingResolver>());
            var host = await bindings.ResolveHostIdAsync(source, "main", true, default);
            if (result.SourceFields["level"] != "private-output" || result.SourceFields.ContainsKey("broken") || !result.UnavailableFields.Contains("broken")
                || host != "89001234567") throw new Exception("Test did not exercise actual CMDBuild values");

            var fixture = new ConversionFixture { Debug = debug, Logs = logs };
            var body = ConversionFixture.Event();
            body["triggerType"] = "direct";
            body["entityType"] = "Server";
            body["entityId"] = "private-id";
            body["correlationId"] = "private-correlation";
            await fixture.Process(body);
            if (fixture.Kafka.Sent.Count != 2) throw new Exception("Expected two direct publications");
            var text = string.Join('\n', capture.Entries);
            if (!text.Contains("Resolved CMDBuild field") || !text.Contains("CMDBuild HTTP retry")
                || !text.Contains("Failed to resolve CMDBuild") || !text.Contains("Resolved stored Zabbix")
                || !text.Contains("Committed CMDBuild Kafka event")
                || text.Contains("CMDBuild GET returned") != (level == "Verbose")
                || text.Contains("private-") || text.Contains("89001234567") || text.Contains("SourceValue") || text.Contains("ResolvedValue"))
                throw new Exception($"Unsafe or incomplete diagnostics at {level}");
        }
    }

    private sealed class FakeHttp : HttpMessageHandler
    {
        private int calls;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (++calls == 1 || path.Contains("private-broken")) throw new HttpRequestException("private-failure " + path);
            var json = path.Contains("private-lookup")
                ? """{"data":[{"_id":"private-input","code":"private-output"}]}"""
                : path.EndsWith("/relations") ? """{"data":[]}""" : """{"data":{"zabbix_main_hostid":"89001234567"}}""";
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json) });
        }
    }

    private sealed class Capture : ILoggerProvider, ILogger
    {
        public List<string> Entries { get; } = [];
        public ILogger CreateLogger(string categoryName) => this;
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel level) => true;
        public void Dispose() { }
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            Entries.Add(formatter(state, exception));
            if (exception is not null) Entries.Add(exception.ToString());
            if (state is IEnumerable<KeyValuePair<string, object?>> fields)
                Entries.AddRange(fields.Select(pair => $"{pair.Key}={pair.Value}"));
        }
    }
}
