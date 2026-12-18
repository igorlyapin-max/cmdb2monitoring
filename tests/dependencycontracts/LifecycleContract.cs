extern alias Writer;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Writer::Cmdb2Monitoring.Logging;
using Writer::Cmdb2Monitoring.Metrics;
using Writer::ZabbixRequests2Api.Kafka;
using Writer::ZabbixRequests2Api.Processing;
using Writer::ZabbixRequests2Api.Zabbix;

sealed class LifecycleContract : HttpMessageHandler, IZabbixClient
{
    private readonly List<string> calls = [];
    private bool loseDeleteReply;

    public static async Task Verify()
    {
        var builder = Host.CreateApplicationBuilder(new HostApplicationBuilderSettings { DisableDefaults = true });
        builder.Configuration["DEPENDENCIES_URL"] = "http://cmdbdependencies2kafka:8080";
        builder.Configuration["DEPENDENCIES_ADMIN_TOKEN"] = "fixture";
        using var api = new LifecycleContract();
        using var http = new HttpClient(api);
        var reader = new ZabbixRequestReader();
        var options = Options.Create(new ZabbixOptions { ValidateHostGroups = false, ValidateTemplates = false });
        using var worker = new KafkaZabbixRequestWorker(
            Options.Create(new KafkaOptions { Input = new KafkaInputOptions { MethodHeaderName="method", EventTypeHeaderName="eventType" } }),
            Options.Create(new ProcessingOptions { RetryDelayMs = 0, MaxRetryAttempts = 3 }), reader,
            new ZabbixRequestValidator(api, options), new ZabbixDynamicHostGroupResolver(api, options, reader),
            api, null!, null!, null!, null!, new ServiceMetrics(), null!,
            Options.Create(new ExtendedDebugLoggingOptions()), NullLogger<KafkaZabbixRequestWorker>.Instance,
            new LifecycleApprovalClient(http,builder.Configuration,builder.Environment));

        foreach (var kind in new[] { "update", "delete" })
        foreach (var action in new[] { "disable", "delete" })
        {
            var fixture = new ConversionFixture { Rules = ConversionFixture.Profiles(policy:action, eventType:kind) };
            var body = ConversionFixture.Event();
            if (kind == "delete")
            {
                body["triggerType"]="direct";
                body["eventType"]="delete";
                body["entityType"]="Server";
                body.Remove("recalculationId");
            }
            await fixture.Process(body);
            var batch = fixture.Kafka.Sent.Where(x => x.Topic=="requests").ToArray();
            if (batch.Length != 3) throw new Exception("Expected three profile requests");
            foreach (var (_, message) in batch)
            {
                var request = reader.Read(message.Key, message.Value);
                if (!worker.MatchesIncomingRoute(request,message.Headers)) throw new Exception("Invalid routing");
                var malformed = JsonNode.Parse(message.Value)!;
                malformed["jsonrpc"] = 2;
                if (worker.MatchesIncomingRoute(reader.Read(message.Key,malformed.ToJsonString()),message.Headers))
                    throw new Exception("Invalid version accepted");
                api.calls.Clear();
                var result = await worker.ProcessRequestWithRetryAsync(request,default);
                var expected = action=="disable" ? "host.update" : kind=="delete" ? "host.delete" : "propose";
                if (!result.Success || !api.calls.SequenceEqual(new[]{"host.get",expected}))
                    throw new Exception($"{kind}/{action}/{request.HostProfileName}: {result.ErrorCode}, calls={string.Join(',',api.calls)}");
                if (expected == "host.delete")
                {
                    api.calls.Clear();
                    api.loseDeleteReply = true;
                    var lost = await worker.ProcessRequestWithRetryAsync(request, default);
                    api.loseDeleteReply = false;
                    if (lost.Success || lost.ErrorCode != "lifecycle_uncertain" || lost.LifecycleOutcome != "uncertain"
                        || lost.Lifecycle is null || !api.calls.SequenceEqual(new[] { "host.get", "host.delete" }))
                        throw new Exception("Lost delete reply was retried or not reported.");
                }
                if (expected != "propose") continue;

                var confirmed = ConversionFixture.Event();
                confirmed["triggerType"] = "manual";
                confirmed["entityType"] = "Server";
                confirmed["approvalProfile"] = request.HostProfileName;
                confirmed["receivedAt"] = DateTimeOffset.UtcNow;
                confirmed["rulesRevision"] = fixture.Revision;
                var repeat = new ConversionFixture { Rules = fixture.Rules };
                await repeat.Process(confirmed);
                var (_, next) = repeat.Kafka.Sent.Single(x => x.Topic == "requests");
                var approved = reader.Read(next.Key, next.Value);
                if (!worker.MatchesIncomingRoute(approved, next.Headers)) throw new Exception("Invalid approval routing");
                api.calls.Clear();
                var deleted = await worker.ProcessRequestWithRetryAsync(approved, default);
                if (!deleted.Success || deleted.LifecycleOutcome != "deleted" || deleted.ZabbixHostId != "42"
                    || !api.calls.SequenceEqual(new[] { "host.get", "claim", "host.delete", "done" }))
                    throw new Exception($"Invalid approval flow {deleted.ErrorCode}: {string.Join(',', api.calls)}");
            }
        }
    }

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        calls.Add(request.RequestUri!.Segments.Last());
        return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.OK));
    }

    public Task<ZabbixApiCallResult> ExecuteAsync(ZabbixRequestDocument request, CancellationToken ct)
    {
        calls.Add(request.Method);
        if (loseDeleteReply && request.Method == "host.delete") throw new IOException("Reply lost.");
        var response = request.Method == "host.get"
            ? JsonSerializer.Serialize(new {jsonrpc="2.0",id=request.Id,result = new[]{new {hostid="42", host="node", name="Node", status="0",
                tags = new[]{new {tag="cmdb2monitoring.identity", value=request.Params.GetProperty("tags")[0].GetProperty("value").GetString()}}}}})
            : """{"result":{"hostids":["42"]}}""";
        return Task.FromResult(new ZabbixApiCallResult(true,response,null,null));
    }

    public Task<HashSet<string>> GetExistingHostGroupIdsAsync(IReadOnlyCollection<string> ids,CancellationToken ct) => throw new NotSupportedException();
    public Task<IReadOnlyDictionary<string,string>> GetHostGroupIdsByNameAsync(IReadOnlyCollection<string> names,CancellationToken ct) => throw new NotSupportedException();
    public Task<string> CreateHostGroupAsync(string name,CancellationToken ct) => throw new NotSupportedException();
    public Task<IReadOnlyDictionary<string,ZabbixTemplateInfo>> GetTemplateInfosAsync(IReadOnlyCollection<string> ids,CancellationToken ct) => throw new NotSupportedException();
}
