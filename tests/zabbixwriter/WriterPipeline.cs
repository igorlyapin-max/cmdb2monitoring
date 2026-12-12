using System.Reflection;
using System.Text;
using System.Text.Json.Nodes;
using Cmdb2Monitoring.Http;
using Cmdb2Monitoring.Kafka;
using Cmdb2Monitoring.Logging;
using Cmdb2Monitoring.Metrics;
using Confluent.Kafka;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using ZabbixRequests2Api.Configuration;
using ZabbixRequests2Api.Kafka;
using ZabbixRequests2Api.Logging;
using ZabbixRequests2Api.Processing;
using ZabbixRequests2Api.Zabbix;

// Run the actual worker, JSON-RPC client, publishers and log serializer without sockets or state files.
sealed class WriterPipeline : IDisposable, IProcessingStateStore
{
    public const string RecalculationId = "c7632ae0-7587-4ed5-8679-a984d0479119";
    private readonly HttpClient http;
    private readonly ApiHandler api = new();
    public ZabbixClient Client { get; }
    public string MutationResponse { set => api.MutationResponse = value; }
    public int MutationCalls => api.MutationCalls;
    private readonly ZabbixBindingEventPublisher bindings;
    private readonly KafkaZabbixRequestWorker worker;
    private readonly IConsumer<string, string> consumer = DispatchProxy.Create<IConsumer<string, string>, KafkaProxy>();
    private readonly IProducer<string, string> producer = DispatchProxy.Create<IProducer<string, string>, KafkaProxy>();
    private List<DeliveryResult<string, string>> Sent => ((KafkaProxy)producer).Sent;
    public KafkaProxy Input => (KafkaProxy)consumer;
    public KafkaProxy Output => (KafkaProxy)producer;
    public IEnumerable<JsonObject> Letters => Sent.Where(item => item.Topic == "dlq")
        .Select(item => JsonNode.Parse(item.Message.Value)!.AsObject());
    public string Logs => string.Join('\n', Sent.Where(item => item.Topic == "logs").Select(item => item.Message.Value));
    public JsonNode? Binding => JsonNode.Parse(Sent.Single(item => item.Topic == "bindings").Message.Value);

    public WriterPipeline(string level)
    {
        var debug = Options.Create(level == "Off" ? new ExtendedDebugLoggingOptions()
            : new ExtendedDebugLoggingOptions { Enabled = true, Level = level });
        var kafka = Options.Create(new KafkaOptions
        {
            Input = new() { Topic = "requests" },
            Output = new() { Topic = "responses" }, BindingOutput = new() { Topic = "bindings" }
        });
        var options = Options.Create(new ZabbixOptions
        {
            ApiEndpoint = "https://private-endpoint.invalid/private-path?secret=private-query",
            User = "private-user", Password = "private-password", ValidateHostGroups = false, ValidateTemplates = false
        });
        ILogger<T> Logger<T>() => new TestLogger<T>(producer);
        http = new HttpClient(new HttpClientResilienceHandler(
            new HttpClientResilienceOptions { BaseDelayMs = 0, MaxDelayMs = 0 },
            new SafeResilienceLogger(Logger<HttpClientResilienceHandler>())) { InnerHandler = api });
        Client = new ZabbixClient(http, options, debug, Logger<ZabbixClient>());
        var reader = new ZabbixRequestReader();
        bindings = new ZabbixBindingEventPublisher(kafka, debug, Logger<ZabbixBindingEventPublisher>(), producer);
        var dlq = new KafkaDeadLetterPublisher(producer, Options.Create(new KafkaDeadLetterOptions { Topic = "dlq" }));
        worker = new KafkaZabbixRequestWorker(kafka, Options.Create(new ProcessingOptions { RetryDelayMs = 0, DelayBetweenObjectsMs = 0 }),
            reader, new ZabbixRequestValidator(Client, options), new ZabbixDynamicHostGroupResolver(Client, options, reader),
            Client, new ZabbixResponsePublisher(producer, kafka, debug, Logger<ZabbixResponsePublisher>()),
            bindings, dlq, this, new ServiceMetrics(), null!, debug, Logger<KafkaZabbixRequestWorker>());
    }

    public async Task Consume(params long[] offsets)
    {
        using var end = new CancellationTokenSource();
        Input.End = end;
        foreach (var offset in offsets)
            Input.Pending.Enqueue(new()
            {
                Topic = "requests", Partition = 0, Offset = offset,
                Message = new()
                {
                    Key = "key", Value = """{"jsonrpc":"2.0","id":17,"method":"usermacro.get","params":{}}""",
                    Headers = new Headers
                    {
                        { "recalculationId", Encoding.UTF8.GetBytes(RecalculationId) },
                        { "attemptId", Encoding.UTF8.GetBytes(Guid.NewGuid().ToString()) },
                        { "requestId", Encoding.UTF8.GetBytes(Guid.NewGuid().ToString()) }
                    }
                }
            });
        await worker.ConsumeAsync(consumer, end.Token);
    }

    public async Task<JsonObject> Process(string json, string attemptId, string requestId, bool dependency = true)
    {
        var headers = new Headers
        {
            { "attemptId", Encoding.UTF8.GetBytes(attemptId) },
            { "requestId", Encoding.UTF8.GetBytes(requestId) },
            { "correlationId", "private-correlation"u8.ToArray() },
            { "hostProfile", "private-profile"u8.ToArray() }
        };
        if (dependency) headers.Add("recalculationId", Encoding.UTF8.GetBytes(RecalculationId));
        var start = Sent.Count;
        await worker.ProcessMessageAsync(new()
        {
            Topic = "requests", Partition = 0, Offset = start,
            Message = new() { Key = "private-key", Value = json, Headers = headers }
        }, consumer, CancellationToken.None);
        var message = Sent.Skip(start).Single(item => item.Topic == "responses").Message;
        if (message.Key != (dependency ? RecalculationId : "private-key")) throw new Exception("Wrong response key");
        return JsonNode.Parse(message.Value)!.AsObject();
    }

    public Task<ProcessingStateDocument?> ReadAsync(CancellationToken token) => throw new NotSupportedException();
    public Task WriteAsync(ProcessingStateDocument state, CancellationToken token) => Task.CompletedTask;

    public void Dispose()
    {
        worker.Dispose();
        bindings.Dispose();
        consumer.Dispose();
        http.Dispose();
    }

    private sealed class ApiHandler : HttpMessageHandler
    {
        private int loginCalls;
        public int MutationCalls { get; private set; }
        public string MutationResponse { get; set; } = """{"jsonrpc":"2.0","id":17,"result":{"hostids":["42"]}}""";

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(token))!;
            var method = body["method"]!.ToString();
            if (method is "host.create" or "host.update" or "host.delete") MutationCalls++;
            var response = method switch
            {
                "user.login" when ++loginCalls == 1 => throw new HttpRequestException("private-retry"),
                "user.login" when loginCalls == 2 => """{"error":{"message":"private-login-error"}}""",
                "user.login" => """{"result":"private-token"}""",
                "host.get" => """{"jsonrpc":"2.0","id":17,"result":[]}""",
                "host.create" or "host.update" or "host.delete" => MutationResponse,
                "usermacro.get" => """{"error":{"code":"private-code","message":"private-error","data":"private-data"}}""",
                "proxy.get" => throw new IOException("private-exception"),
                _ => throw new NotSupportedException()
            };
            return new HttpResponseMessage { Content = new StringContent(response) };
        }
    }

    private sealed class TestLogger<T>(IProducer<string, string> producer) : ILogger<T>
    {
        private readonly KafkaElkLogger sink = new(typeof(T).Name, new() { Topic = "logs" }, producer);
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel level) => sink.IsEnabled(level);
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? ex, Func<TState, Exception?, string> format)
            => sink.Log(level, id, state, ex, format);
    }

    public class KafkaProxy : DispatchProxy
    {
        public List<DeliveryResult<string, string>> Sent { get; } = [];
        public Queue<ConsumeResult<string, string>> Pending { get; } = new();
        public List<long> Committed { get; } = [];
        public CancellationTokenSource? End { get; set; }
        public bool Closed { get; private set; }
        public bool FailResponse { get; set; }
        protected override object? Invoke(MethodInfo? method, object?[]? args)
        {
            switch (method!.Name)
            {
                case "Subscribe":
                case "Dispose": return null;
                case "Close": Closed = true; return null;
                case "Commit":
                    Committed.Add(((ConsumeResult<string, string>)args![0]!).Offset.Value);
                    return null;
                case "Consume":
                    if (Pending.TryDequeue(out var item)) return item;
                    End!.Cancel();
                    return null;
            }
            if (method.Name != "ProduceAsync") throw new NotSupportedException(method.Name);
            if (FailResponse && (string)args![0]! == "responses") throw new IOException("private-receipt-failure");
            var result = new DeliveryResult<string, string>
            {
                Topic = (string)args![0]!, Message = (Message<string, string>)args[1]!, Offset = Sent.Count, Partition = 0
            };
            Sent.Add(result);
            return Task.FromResult(result);
        }
    }
}
