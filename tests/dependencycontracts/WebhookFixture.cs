extern alias Webhook;

using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Webhook::Cmdb2Monitoring.Logging;
using Webhook::Cmdb2Monitoring.Metrics;
using Webhook::CmdbWebhooks2Kafka.Configuration;
using Webhook::CmdbWebhooks2Kafka.Endpoints;
using Webhook::CmdbWebhooks2Kafka.Kafka;

sealed class WebhookFixture : IAsyncDisposable
{
    private readonly WebApplication app;
    private readonly RequestDelegate handle;
    public RecordingKafka Kafka { get; } = new();

    public WebhookFixture(string dependenciesTopic = "related")
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.Services.AddSingleton(Options.Create(new CmdbWebhookOptions
        {
            Source = "cmdbuild", Route = "/webhooks/cmdbuild", EndpointTag = "CMDBuild",
            AuthorizationMode = "Disabled", EventTypeFields = ["eventType"], EntityTypeFields = ["className"],
            EntityIdFields = ["id"], SearchContainers = ["card"], TechnicalFields = "zabbix_main_hostid, auditTime ",
            BindingClassName = "CustomBinding"
        }));
        builder.Services.AddSingleton(Options.Create(new KafkaOptions
        {
            Topic = "normal", DependenciesTopic = dependenciesTopic, SourceHeaderName = "source", EventTypeHeaderName = "eventType"
        }));
        builder.Services.AddSingleton(Options.Create(new ExtendedDebugLoggingOptions()));
        builder.Services.AddSingleton(Kafka.Producer);
        builder.Services.AddSingleton<IKafkaEventPublisher, KafkaEventPublisher>();
        builder.Services.AddSingleton<WebhookRateLimiter>();
        builder.Services.AddSingleton<IServiceMetrics, ServiceMetrics>();
        app = builder.Build();
        app.MapCmdbWebhookEndpoints();
        handle = ((IEndpointRouteBuilder)app).DataSources.SelectMany(source => source.Endpoints).Single().RequestDelegate!;
    }

    public async Task<JsonNode> Post(string body, int expected = 202, string correlation = TestIds.Correlation)
    {
        var context = new DefaultHttpContext { RequestServices = app.Services };
        context.Request.Method = "POST";
        context.Request.ContentType = "application/json";
        context.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(body));
        context.Request.Headers["correlationId"] = correlation;
        context.Response.Body = new MemoryStream();
        await handle(context);
        if (context.Response.StatusCode != expected)
            throw new InvalidOperationException($"Expected HTTP {expected}, got {context.Response.StatusCode}");
        context.Response.Body.Position = 0;
        return (await JsonNode.ParseAsync(context.Response.Body))!;
    }

    public ValueTask DisposeAsync() => app.DisposeAsync();
}
