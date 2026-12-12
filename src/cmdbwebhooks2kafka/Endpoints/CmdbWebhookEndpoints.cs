using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Cmdb2Monitoring.Logging;
using Cmdb2Monitoring.Kafka;
using Cmdb2Monitoring.Metrics;
using CmdbWebhooks2Kafka.Configuration;
using CmdbWebhooks2Kafka.Kafka;
using CmdbWebhooks2Kafka.Models;
using Microsoft.Extensions.Options;

namespace CmdbWebhooks2Kafka.Endpoints;

public static class CmdbWebhookEndpoints
{
    public static IEndpointRouteBuilder MapCmdbWebhookEndpoints(this IEndpointRouteBuilder endpoints)
    {
        var webhookOptions = endpoints.ServiceProvider.GetRequiredService<IOptions<CmdbWebhookOptions>>().Value;

        var group = endpoints.MapGroup(webhookOptions.Route)
            .WithTags(webhookOptions.EndpointTag);

        group.MapPost("", async (
            HttpRequest request,
            IKafkaEventPublisher publisher,
            IOptions<CmdbWebhookOptions> cmdbWebhookOptions,
            IOptions<KafkaOptions> kafkaOptions,
            IOptions<ExtendedDebugLoggingOptions> debugLoggingOptions,
            WebhookRateLimiter rateLimiter,
            IServiceMetrics metrics,
            ILoggerFactory loggerFactory,
            CancellationToken cancellationToken) =>
        {
            var logger = loggerFactory.CreateLogger("CmdbWebhookEndpoints");
            var options = cmdbWebhookOptions.Value;
            var rateLimitKey = request.HttpContext.Connection.RemoteIpAddress?.ToString() ?? "unknown";
            if (!rateLimiter.TryAcquire(rateLimitKey, options.RateLimit))
            {
                metrics.Increment("webhook_rejected_rate_limited");
                logger.LogWarning("Rejected CMDBuild webhook from {RemoteAddress}: rate limit exceeded", rateLimitKey);

                return Results.StatusCode(StatusCodes.Status429TooManyRequests);
            }

            if (!ValidateWebhookAuthorization(request, options))
            {
                metrics.Increment("webhook_rejected_auth");
                logger.LogWarning("Rejected CMDBuild webhook with missing or invalid Bearer token");

                return Results.Unauthorized();
            }

            var correlationId = KafkaCorrelation.Ensure(request.Headers[KafkaCorrelation.HeaderName].FirstOrDefault());
            CmdbWebhookEnvelope envelope;

            try
            {
                using var document = await JsonDocument.ParseAsync(request.Body,
                    new JsonDocumentOptions { AllowDuplicateProperties = false }, cancellationToken);
                envelope = CmdbWebhookEnvelope.FromPayload(document.RootElement, options, correlationId);
            }
            catch (JsonException ex)
            {
                metrics.Increment("webhook_rejected_invalid_json");
                logger.LogWarning(ex, "Received CMDBuild webhook with invalid JSON payload");

                return Results.BadRequest(new
                {
                    status = "invalid_json"
                });
            }

            var topic = kafkaOptions.Value.TopicFor(envelope.IsRelated);
            var reason = envelope.SkipReason(options);
            if (envelope.IsRelated && string.IsNullOrWhiteSpace(topic)) reason = "dependencies_disabled";
            if (reason is not null)
            {
                metrics.Increment("webhook_ignored");
                logger.LogBasic(debugLoggingOptions, "Ignored webhook: {Reason}, correlation {CorrelationId}", reason, envelope.CorrelationId);
                return Results.Accepted(value: new { status = "ignored", reason, envelope.CorrelationId });
            }

            logger.LogBasic(
                debugLoggingOptions,
                "Received webhook payload for event {EventType}, entity type {EntityType}, entity id {EntityId}, correlation {CorrelationId}",
                envelope.EventType,
                envelope.EntityType ?? "<unknown>",
                envelope.EntityId ?? "<unknown>",
                envelope.CorrelationId);
            logger.LogInformation(
                "Received CMDBuild webhook event {EventType} for {EntityType} {EntityId}",
                envelope.EventType,
                envelope.EntityType ?? "<unknown>",
                envelope.EntityId ?? "<unknown>");

            await publisher.PublishAsync(envelope, cancellationToken);
            metrics.Increment("webhook_accepted");
            logger.LogBasic(
                debugLoggingOptions,
                "Webhook event {EventType} for {EntityType}/{EntityId} accepted for Kafka topic {Topic}, correlation {CorrelationId}",
                envelope.EventType,
                envelope.EntityType ?? "<unknown>",
                envelope.EntityId ?? "<unknown>",
                topic,
                envelope.CorrelationId);

            return Results.Accepted(value: new
            {
                status = "accepted",
                topic,
                envelope.EventType,
                envelope.EntityType,
                envelope.EntityId,
                envelope.CorrelationId,
                envelope.ReceivedAt
            });
        });

        return endpoints;
    }

    private static bool ValidateWebhookAuthorization(HttpRequest request, CmdbWebhookOptions options)
    {
        if (!options.RequiresBearerToken())
        {
            return true;
        }

        if (!AuthenticationHeaderValue.TryParse(request.Headers.Authorization.ToString(), out var header)
            || !string.Equals(header.Scheme, "Bearer", StringComparison.OrdinalIgnoreCase)
            || string.IsNullOrWhiteSpace(header.Parameter))
        {
            return false;
        }

        return FixedTimeEquals(header.Parameter, options.BearerToken);
    }

    private static bool FixedTimeEquals(string actual, string expected)
    {
        var actualBytes = Encoding.UTF8.GetBytes(actual);
        var expectedBytes = Encoding.UTF8.GetBytes(expected);
        return actualBytes.Length == expectedBytes.Length
            && CryptographicOperations.FixedTimeEquals(actualBytes, expectedBytes);
    }
}
