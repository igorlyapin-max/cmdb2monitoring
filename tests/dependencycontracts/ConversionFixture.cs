using System.Text;
using System.Text.Json.Nodes;
using Cmdb2Monitoring.Kafka;
using Cmdb2Monitoring.Logging;
using Cmdb2Monitoring.Metrics;
using Cmdb2Monitoring.Workers;
using CmdbKafka2Zabbix.Configuration;
using CmdbKafka2Zabbix.Conversion;
using CmdbKafka2Zabbix.Kafka;
using CmdbKafka2Zabbix.Processing;
using CmdbKafka2Zabbix.Rules;
using Confluent.Kafka;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

static class TestIds
{
    public const string Correlation = "6413fd75-02c9-4a48-aab4-07f14e76b15d";
    public const string Recalculation = "d63773c1-f38a-4176-a71e-990e77064737";
}

sealed class PartialBindings : ICmdbZabbixHostBindingResolver
{
    public Task<string?> ResolveHostIdAsync(CmdbSourceEvent source, string profile, bool main, CancellationToken token)
        => profile == "mgmt" ? throw new HostBindingLookupException(new IOException())
            : Task.FromResult<string?>(main ? "707" : null);
}

sealed class ConversionFixture : IConversionRulesProvider, IProcessingStateStore, IKafkaDeadLetterPublisher
{
    public RecordingKafka Kafka { get; init; } = new();
    public ILoggerFactory Logs { get; init; } = NullLoggerFactory.Instance;
    public ExtendedDebugLoggingOptions Debug { get; init; } = new();
    public ProcessingStateDocument? State { get; private set; }
    public string SummaryTopic { get; init; } = "summaries";
    public ConversionRulesDocument Rules { get; init; } = Profiles();
    public ICmdbZabbixHostBindingResolver Bindings { get; init; } = NullCmdbZabbixHostBindingResolver.Instance;

    public static JsonObject Event() => new()
    {
        ["source"] = "cmdbuild", ["triggerType"] = "dependency", ["eventType"] = "update",
        ["entityId"] = "7", ["className"] = "Server", ["correlationId"] = TestIds.Correlation,
        ["recalculationId"] = TestIds.Recalculation,
        ["payload"] = new JsonObject { ["id"] = 7, ["className"] = "Server", ["code"] = "node-7" }
    };

    public static ConversionRulesDocument Profiles(bool suppressed = false, string? policy = null, string eventType = "update")
    {
        var always = new RuleCondition { Expression = new() { Operator = "always" } };
        return new ConversionRulesDocument
        {
            HostLifecycle = policy is null ? null : new(policy, policy),
            Source = new() { Fields = new() { ["code"] = new() { Source = "code" } } },
            EventRoutingRules =
            [
                new()
                {
                    EventType = eventType, Method = "host." + eventType, TemplateName = eventType == "update" ? "hostUpdateJsonRpcRequestLines" : "hostDeleteJsonRpcRequestLines",
                    RequiresZabbixHostId = true,
                    FallbackMethod = "host.get", FallbackTemplateName = "hostGetByHostJsonRpcRequestLines",
                    RequiredFields = ["entityId", "className"]
                }
            ],
            MonitoringSuppressionRules = suppressed
                ? [new() { When = always, Name = "private-rule", Reason = "confidential wording" }] : [],
            HostProfiles = new[] { "main", "mgmt", "skipped" }.Select(profile => new HostProfileRule
            {
                Name = profile, IsMainProfile = profile == "main", When = new() { Expression = new() { Field = "className", Operator = "equals", Value = "Server" } },
                HostNameTemplate = profile + "-<#= Model.EntityId #>"
            }).ToArray(),
            TemplateSelectionRules = policy is not null ? [] : new[] { "main", "mgmt" }.Select(profile => new SelectionRule
            {
                When = new() { Expression = new()
                {
                    Operator = "all", Items =
                    [
                        new() { Operator = "equals", Field = "hostProfile", Value = profile },
                    ]
                } },
                Templates = [new() { TemplateId = "42" }]
            }).ToArray(),
            T4Templates = new() { HostGetByHostJsonRpcRequestLines = ["standard"], HostUpdateJsonRpcRequestLines = ["standard"] }
        };
    }

    public async Task Process(JsonObject body, string? header = null)
    {
        var options = Options.Create(new KafkaOptions
        {
            DependencyResultsTopic = SummaryTopic,
            Output = new KafkaOutputOptions
            {
                Topic = "requests", MethodHeaderName = "method",
                EventTypeHeaderName = "eventType", EntityIdHeaderName = "entityId"
            }
        });
        var debug = Options.Create(Debug);
        var conversion = Options.Create(new ConversionRulesOptions { SourceId = "test" });
        using var http = new HttpClient();
        var resolver = new CmdbSourceFieldResolver(http, Options.Create(new CmdbuildOptions { Enabled = false }),
            debug, Logs.CreateLogger<CmdbSourceFieldResolver>());
        var converter = new CmdbToZabbixConverter(new T4TemplateRenderer(conversion), conversion, Bindings);
        var publisher = new ZabbixRequestPublisher(Kafka.Producer, options, debug, Logs.CreateLogger<ZabbixRequestPublisher>());
        using var worker = new KafkaConversionWorker(options, this, new CmdbEventReader(), resolver, converter, publisher,
            this, this, new ServiceMetrics(), new KafkaConsumerReadiness(), Options.Create(new WorkerRuntimeOptions()),
            debug, Logs.CreateLogger<KafkaConversionWorker>());
        var message = new Message<string, string> { Key = "7", Value = body.ToJsonString(), Headers = new() };
        if (header is not null) message.Headers.Add("correlationId", Encoding.UTF8.GetBytes(header));
        await worker.ProcessMessageAsync(new ConsumeResult<string, string>
        {
            Topic = "normal", Partition = 1, Offset = 19, Message = message
        }, Kafka.Consumer, CancellationToken.None);
    }

    public string Revision { get; set; } = new('a', 64);
    public Task<(ConversionRulesDocument Rules, string Sha256)> GetSnapshotAsync(CancellationToken token) =>
        Task.FromResult((Rules, Revision));
    public Task<ConversionRulesStatusResult> GetStatusAsync(CancellationToken token) => throw new NotSupportedException();
    public Task<ConversionRulesReloadResult> ReloadAsync(CancellationToken token) => throw new NotSupportedException();
    public Task<ProcessingStateDocument?> ReadAsync(CancellationToken token) => Task.FromResult(State);

    public Task WriteAsync(ProcessingStateDocument state, CancellationToken token)
    {
        State = state;
        return Task.CompletedTask;
    }

    public Task<DeliveryResult<string, string>?> PublishAsync(KafkaDeadLetterMessage message, CancellationToken token)
    {
        Kafka.Sequence.Add("dlq");
        return Task.FromResult<DeliveryResult<string, string>?>(null);
    }
}
