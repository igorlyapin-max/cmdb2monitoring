using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Cmdb2Monitoring.Kafka;
using Cmdb2Monitoring.Logging;
using Cmdb2Monitoring.Metrics;
using Cmdb2Monitoring.Workers;
using Confluent.Kafka;
using Microsoft.Extensions.Options;
using ZabbixRequests2Api.Kafka;
using ZabbixRequests2Api.Zabbix;

namespace ZabbixRequests2Api.Processing;

public sealed partial class KafkaZabbixRequestWorker(
    IOptions<KafkaOptions> kafkaOptions,
    IOptions<ProcessingOptions> processingOptions,
    ZabbixRequestReader requestReader,
    ZabbixRequestValidator requestValidator,
    ZabbixDynamicHostGroupResolver dynamicHostGroupResolver,
    IZabbixClient zabbixClient,
    IZabbixResponsePublisher responsePublisher,
    IZabbixBindingEventPublisher bindingEventPublisher,
    IKafkaDeadLetterPublisher deadLetterPublisher,
    IProcessingStateStore stateStore,
    IServiceMetrics metrics,
    IOptions<WorkerRuntimeOptions> workerOptions,
    IOptions<ExtendedDebugLoggingOptions> debugLoggingOptions,
    ILogger<KafkaZabbixRequestWorker> logger,
    LifecycleApprovalClient? approvals = null) : BackgroundService
{
    private const string IdentityTag = "cmdb2monitoring.identity";
    private readonly object inFlightLock = new();
    private Task? inFlightTask;
    private volatile bool stopRequested;

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        stopRequested = true;
        var currentTask = CurrentInFlightTask();
        if (currentTask is { IsCompleted: false })
        {
            var timeoutSeconds = Math.Max(1, workerOptions.Value.ShutdownTimeoutSeconds);
            logger.LogInformation(
                "Waiting up to {ShutdownTimeoutSeconds} second(s) for current Zabbix request message to finish",
                timeoutSeconds);
            try
            {
                await currentTask.WaitAsync(TimeSpan.FromSeconds(timeoutSeconds), cancellationToken);
            }
            catch (TimeoutException)
            {
                logger.LogWarning(
                    "Timed out waiting for current Zabbix request message after {ShutdownTimeoutSeconds} second(s); stopping worker",
                    timeoutSeconds);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                logger.LogWarning("Zabbix request worker shutdown wait was canceled.");
            }
        }

        await base.StopAsync(cancellationToken);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var previousState = await stateStore.ReadAsync(stoppingToken);
        if (previousState is not null)
        {
            logger.LogInformation(
                "Loaded processing state: input {Topic}[{Partition}]@{Offset}, success {Success}, processed at {ProcessedAt}",
                previousState.LastInputTopic ?? "<unknown>",
                previousState.LastInputPartition,
                previousState.LastInputOffset,
                previousState.Success,
                previousState.ProcessedAt);
        }

        // The local snapshot is diagnostic only. Kafka owns the position on every assignment.
        using var consumer = new ConsumerBuilder<string, string>(kafkaOptions.Value.Input.BuildConsumerConfig()).Build();
        try
        {
            await ConsumeAsync(consumer, stoppingToken);
        }
        catch (Exception) when (!stoppingToken.IsCancellationRequested)
        {
            Environment.ExitCode = 1;
            throw;
        }
    }

    internal async Task ConsumeAsync(IConsumer<string, string> consumer, CancellationToken stoppingToken)
    {
        var inputOptions = kafkaOptions.Value.Input;
        consumer.Subscribe(inputOptions.Topic);

        logger.LogInformation(
            "Started Kafka consumer for topic {InputTopic} and group {GroupId}",
            inputOptions.Topic,
            inputOptions.GroupId);

        try
        {
            while (!stoppingToken.IsCancellationRequested && !stopRequested)
            {
                ConsumeResult<string, string>? consumed = null;

                try
                {
                    consumed = consumer.Consume(TimeSpan.FromMilliseconds(inputOptions.PollTimeoutMs));
                    if (consumed is null)
                    {
                        continue;
                    }

                    logger.LogBasic(
                        debugLoggingOptions,
                        "Consumed Zabbix request from {Topic}[{Partition}]@{Offset}",
                        consumed.Topic,
                        consumed.Partition.Value,
                        consumed.Offset.Value);
                    logger.LogVerbose(
                        debugLoggingOptions,
                        "Consumed Zabbix request with {PayloadLength} characters",
                        consumed.Message.Value?.Length ?? 0);

                    var processingTask = ProcessMessageAsync(consumed, consumer, stoppingToken);
                    TrackInFlightTask(processingTask);
                    try
                    {
                        await processingTask;
                    }
                    finally
                    {
                        ClearInFlightTask(processingTask);
                    }

                    if (!stopRequested)
                    {
                        await DelayBeforeNextObjectAsync(stoppingToken);
                    }
                }
                catch (ConsumeException ex) when (consumed is null && !ex.Error.IsFatal && ex.ConsumerRecord is null)
                {
                    logger.LogError("Kafka consume error: {KafkaCode}", ex.Error.Code);
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    logger.LogCritical(
                        "Kafka processing failed at {Topic}[{Partition}]@{Offset} ({ExceptionType}); stopping before the next offset",
                        consumed?.Topic ?? "<unknown>",
                        consumed?.Partition.Value,
                        consumed?.Offset.Value,
                        ex.GetType().Name);

                    // A later commit would acknowledge this record too. Do not expose raw exceptions to host logs.
                    throw new InvalidOperationException("Zabbix writer stopped before the next Kafka offset.");
                }
            }
        }
        finally
        {
            consumer.Close();
        }
    }

    private Task? CurrentInFlightTask()
    {
        lock (inFlightLock)
        {
            return inFlightTask;
        }
    }

    private void TrackInFlightTask(Task task)
    {
        lock (inFlightLock)
        {
            inFlightTask = task;
        }
    }

    private void ClearInFlightTask(Task task)
    {
        lock (inFlightLock)
        {
            if (ReferenceEquals(inFlightTask, task))
            {
                inFlightTask = null;
            }
        }
    }

    internal async Task ProcessMessageAsync(
        ConsumeResult<string, string> consumed,
        IConsumer<string, string> consumer,
        CancellationToken cancellationToken)
    {
        var totalStopwatch = Stopwatch.StartNew();
        var stageStopwatch = Stopwatch.StartNew();
        long parseMs = 0;
        long processMs = 0;
        long publishCommitMs = 0;

        ZabbixRequestDocument? request = null;
        ZabbixProcessingResult result;
        var correlationId = KafkaCorrelation.Ensure(consumed.Message.Headers);

        try
        {
            request = requestReader.Read(consumed.Message.Key, consumed.Message.Value);
            request.CorrelationId ??= correlationId;
            correlationId = request.CorrelationId;
            parseMs = stageStopwatch.ElapsedMilliseconds;
            logger.LogBasic(
                debugLoggingOptions,
                "Parsed Zabbix request in {ParseMs} ms",
                parseMs);
        }
        catch (JsonException ex)
        {
            parseMs = stageStopwatch.ElapsedMilliseconds;
            logger.LogWarning(
                "Skipping invalid JSON message from {Topic}[{Partition}]@{Offset}",
                consumed.Topic,
                consumed.Partition.Value,
                consumed.Offset.Value);

            result = ZabbixProcessingResult.FromValidationError(
                request: null,
                errorCode: "invalid_json",
                errorMessage: ex.Message,
                missingHostGroups: [],
                missingTemplates: [],
                missingTemplateGroups: []) with
            {
                CorrelationId = correlationId
            };
            await PublishDeadLetterAsync(
                consumed,
                "invalid_json",
                "Invalid Zabbix request JSON.",
                correlationId,
                rulesVersion: null,
                ex,
                cancellationToken);
            metrics.Increment("dead_letter_published");

            stageStopwatch.Restart();
            await PublishStateAndCommitAsync(consumed, consumer, result, cancellationToken);
            publishCommitMs = stageStopwatch.ElapsedMilliseconds;
            LogStageDurations(
                consumed,
                result,
                totalStopwatch.ElapsedMilliseconds,
                parseMs,
                processMs,
                publishCommitMs);
            return;
        }

        stageStopwatch.Restart();
        if (MatchesIncomingRoute(request, consumed.Message.Headers))
            result = await ProcessRequestWithRetryAsync(request, cancellationToken);
        else
        {
            metrics.Increment("event_route_mismatch");
            result = Reject(request, "event_route_mismatch", "Kafka route does not match the Zabbix request.");
            if (request.Lifecycle is not null)
            {
                await PublishDeadLetterAsync(consumed, "event_route_mismatch", "Invalid lifecycle request.",
                    correlationId, request.RulesVersion, null, cancellationToken);
                metrics.Increment("dead_letter_published");
            }
        }
        if (string.IsNullOrWhiteSpace(result.CorrelationId))
        {
            result = result with { CorrelationId = request.CorrelationId ?? correlationId };
        }
        processMs = stageStopwatch.ElapsedMilliseconds;
        logger.LogBasic(
            debugLoggingOptions,
            "Zabbix processing result: success {Success}, sent {ZabbixRequestSent}, error {ErrorCode}",
            result.Success,
            result.ZabbixRequestSent,
            result.DiagnosticErrorCode ?? "<none>");
        logger.LogVerbose(
            debugLoggingOptions,
            "Zabbix response: {ResponseLength} characters",
            result.ZabbixResponseJson?.Length ?? 0);
        stageStopwatch.Restart();
        if (!result.Success && string.Equals(result.ErrorCode, "zabbix_api_error", StringComparison.OrdinalIgnoreCase))
        {
            await PublishDeadLetterAsync(
                consumed,
                "zabbix_api_error",
                "Zabbix API request failed after retry attempts.",
                result.CorrelationId ?? correlationId,
                result.RulesVersion,
                exception: null,
                cancellationToken);
            metrics.Increment("dead_letter_published");
        }
        await PublishStateAndCommitAsync(consumed, consumer, result, cancellationToken);
        publishCommitMs = stageStopwatch.ElapsedMilliseconds;
        LogStageDurations(
            consumed,
            result,
            totalStopwatch.ElapsedMilliseconds,
            parseMs,
            processMs,
            publishCommitMs);

        var action = request.IsUpdateFallback
            ? result.Method switch
            {
                "host.create" => "create_on_update",
                "host.update" => "recover_by_identity",
                _ => "lookup_by_identity"
            }
            : IsDirectUpdateRequest(request) ? "update_by_id" : "other";
        logger.LogInformation(
            "Processed Zabbix request from {Topic}[{Partition}]@{Offset}, action {BindingAction}, success {Success}, error {ErrorCode}",
            consumed.Topic,
            consumed.Partition.Value,
            consumed.Offset.Value,
            action,
            result.Success,
            result.DiagnosticErrorCode ?? "<none>");
    }

    private void LogStageDurations(
        ConsumeResult<string, string> consumed,
        ZabbixProcessingResult result,
        long totalMs,
        long parseMs,
        long processMs,
        long publishCommitMs)
    {
        logger.LogBasic(
            debugLoggingOptions,
            "Zabbix request stage durations for {Topic}[{Partition}]@{Offset}, success {Success}: total {TotalMs} ms, parse {ParseMs} ms, process {ProcessMs} ms, publishCommit {PublishCommitMs} ms",
            consumed.Topic,
            consumed.Partition.Value,
            consumed.Offset.Value,
            result.Success,
            totalMs,
            parseMs,
            processMs,
            publishCommitMs);
    }

    internal bool MatchesIncomingRoute(ZabbixRequestDocument request, Headers? headers)
    {
        var input = kafkaOptions.Value.Input;
        var method = headers?.Where(h => h.Key == input.MethodHeaderName).ToArray() ?? [];
        var events = headers?.Where(h => h.Key == input.EventTypeHeaderName).ToArray() ?? [];
        static string Text(IHeader h) => System.Text.Encoding.UTF8.GetString(h.GetValueBytes() ?? []);
        if (method.Length > 1 || events.Length > 1 || method.Length == 1 && Text(method[0]) != request.Method)
            return false;
        string? eventType = events.Length == 1 ? Text(events[0]) : null;
        if (request.Root.TryGetProperty("cmdb2monitoring", out var meta) && meta.ValueKind == JsonValueKind.Object
            && meta.TryGetProperty("eventType", out var body))
        {
            if (body.ValueKind != JsonValueKind.String || eventType is not null
                && !string.Equals(eventType, body.GetString(), StringComparison.OrdinalIgnoreCase)) return false;
            eventType = body.GetString();
        }
        if (request.Lifecycle is { } intent) return ValidIntent(request, intent, eventType);
        // Standalone JSON-RPC tools have no CMDB event contract.
        return eventType is null || ZabbixEventRoute.Matches(eventType, request.Method,
            request.FallbackForMethod, request.CreateOnUpdateWhenMissing);
    }

    private async Task PublishDeadLetterAsync(
        ConsumeResult<string, string> consumed,
        string errorCode,
        string errorMessage,
        string correlationId,
        string? rulesVersion,
        Exception? exception,
        CancellationToken cancellationToken)
    {
        // Neither malformed JSON nor arbitrary macro/PSK/credential fields are safe to replay from the DLQ.
        var payload = SafePayloadDiagnostics.DescribeJson(consumed.Message.Value);
        var delivery = await deadLetterPublisher.PublishAsync(new KafkaDeadLetterMessage(
            Service: "zabbixrequests2api",
            ErrorCode: errorCode,
            ErrorMessage: errorMessage,
            CorrelationId: correlationId,
            InputTopic: consumed.Topic,
            InputPartition: consumed.Partition.Value,
            InputOffset: consumed.Offset.Value,
            InputKey: consumed.Message.Key,
            OriginalPayload: JsonSerializer.Serialize(new { redacted = true, byteCount = payload.ByteCount, sha256 = payload.Sha256 }),
            RulesVersion: rulesVersion,
            ExceptionType: exception?.GetType().FullName,
            OccurredAt: DateTimeOffset.UtcNow), cancellationToken);

        if (delivery is not null)
        {
            logger.LogWarning(
                "Published dead-letter message for {InputTopic}[{Partition}]@{Offset} to {DeadLetterTopic}[{DeadLetterPartition}]@{DeadLetterOffset}",
                consumed.Topic,
                consumed.Partition.Value,
                consumed.Offset.Value,
                delivery.Topic,
                delivery.Partition.Value,
                delivery.Offset.Value);
        }
    }

    internal async Task<ZabbixProcessingResult> ProcessRequestWithRetryAsync(
        ZabbixRequestDocument request,
        CancellationToken cancellationToken)
    {
        var maxAttempts = Math.Max(1, processingOptions.Value.MaxRetryAttempts);
        for (var attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                return await ProcessRequestAsync(request, cancellationToken);
            }
            catch (Exception ex) when (attempt < maxAttempts)
            {
                var retryDelay = CalculateRetryDelay(attempt);
                logger.LogWarning(
                    "Zabbix request failed ({ExceptionType}) on attempt {Attempt}/{MaxAttempts}; retrying after {RetryDelayMs} ms",
                    ex.GetType().Name,
                    attempt,
                    maxAttempts,
                    retryDelay.TotalMilliseconds);

                await Task.Delay(retryDelay, cancellationToken);
            }
            catch (Exception ex)
            {
                logger.LogError(
                    "Zabbix request failed ({ExceptionType}) after {MaxAttempts} attempts",
                    ex.GetType().Name,
                    maxAttempts);

                return ZabbixProcessingResult.FromException(request, ex);
            }
        }

        return ZabbixProcessingResult.FromValidationError(
            request,
            "zabbix_api_error",
            "Unexpected processing failure.",
            [],
            [],
            []);
    }

    private TimeSpan CalculateRetryDelay(int attempt)
    {
        var options = processingOptions.Value;
        var baseDelay = Math.Max(0, options.RetryDelayMs);
        var maxDelay = Math.Max(baseDelay, options.RetryMaxDelayMs);
        var multiplier = Math.Max(1, options.RetryBackoffMultiplier);
        var delay = Math.Min(maxDelay, baseDelay * Math.Pow(multiplier, Math.Max(0, attempt - 1)));
        var jitterRatio = Math.Clamp(options.RetryJitterRatio, 0, 1);
        if (jitterRatio > 0)
        {
            var jitterFactor = 1 + ((Random.Shared.NextDouble() * 2) - 1) * jitterRatio;
            delay *= jitterFactor;
        }

        return TimeSpan.FromMilliseconds(Math.Max(0, delay));
    }

    private async Task<ZabbixProcessingResult> ProcessRequestAsync(
        ZabbixRequestDocument request,
        CancellationToken cancellationToken)
    {
        if (request.Lifecycle is { } intent)
        {
            if (!ValidIntent(request, intent, ReadString(request.Root.GetProperty("cmdb2monitoring"), "eventType")))
                return Reject(request, "event_route_mismatch", "Invalid lifecycle action.");
            var lifecycleResult = await ProcessLifecycleAsync(request, intent, cancellationToken);
            if (!lifecycleResult.Success) metrics.Increment("lifecycle_refused");
            logger.LogInformation("Lifecycle {OperationId} action {Action} reason {Reason} profile {Profile} outcome {Outcome}",
                intent.OperationId, intent.Action, intent.Reason, request.HostProfileName, lifecycleResult.LifecycleOutcome ?? lifecycleResult.DiagnosticErrorCode);
            return lifecycleResult with { Lifecycle = intent };
        }

        var shape = ZabbixRequestValidator.ValidateShape(request);
        if (!shape.IsValid) return ValidationFailure(request, shape);

        var create = string.Equals(request.Method, "host.create", StringComparison.OrdinalIgnoreCase);
        var fallback = request.IsUpdateFallback || request.IsDeleteFallback;
        if (!create && !fallback && !IsHostUpdateOrDeleteRequest(request))
            return await ExecuteValidatedAsync(request, cancellationToken);

        var byIdentity = create || fallback;
        var invalid = ValidateIdentityPayload(request, byIdentity || request.Method.Equals("host.delete", StringComparison.OrdinalIgnoreCase)) ?? ValidateProtectedHostPayload(request);
        if (invalid is not null) return invalid;

        var update = IsDirectUpdateRequest(request) || request.IsUpdateFallback;
        var (hosts, error) = await ResolveTargetsAsync(request, byIdentity, update, cancellationToken);
        if (error is not null) return error;
        if (hosts.Length == 0)
        {
            if (create) return await CreateHostAsync(request, cancellationToken);
            return await MissingFallbackAsync(request, cancellationToken);
        }

        var target = hosts[0];
        if (create)
        {
            logger.LogBasic(debugLoggingOptions, "Restoring binding for existing host on host.create replay");
            return ZabbixProcessingResult.FromCreateReplay(request, target.HostId, target.Host!);
        }

        if (!update)
        {
            var delete = fallback
                ? requestReader.Read(request.EntityId, BuildHostDeleteRequestJson(request, target.HostId), target.Host)
                : request;
            var result = await ExecuteValidatedAsync(delete, cancellationToken);
            return hosts.Length == 1 ? result with { Host = target.Host, ZabbixHostId = result.Success ? target.HostId : null } : result;
        }

        var desired = fallback ? request.FallbackUpdateParams : request.Params;
        if (desired.ValueKind != JsonValueKind.Object)
            return Reject(request, "missing_update_payload", "Fallback host.update params are missing.");
        var requestedHost = ReadString(desired, "host") ?? target.Host;
        var merged = requestReader.Read(request.EntityId, BuildHostUpdateRequestJson(request, desired, target), requestedHost);
        var conflict = await CheckNamesAsync(merged, target.HostId, lookupHost: null, cancellationToken);
        var outcome = conflict ?? await ExecuteValidatedAsync(merged, cancellationToken);
        if (outcome.Success && CanRecover(target) && ReadString(merged.Params, "status") == "0")
        {
            metrics.Increment("lifecycle_recovered");
            return outcome with { LifecycleOutcome = "recovered" };
        }
        return outcome.Success ? outcome : outcome with { Host = target.Host };
    }

    private static ZabbixProcessingResult? ValidateIdentityPayload(ZabbixRequestDocument request, bool required, bool lookupOnly = false)
    {
        if (required && request.Identity is null)
            return Reject(request, "missing_host_identity", "A trusted host identity is required for create and fallback.");
        if (request.Identity is { } identity && (identity.Length != 67
            || !identity.StartsWith("v1:", StringComparison.Ordinal)
            || identity.AsSpan(3).ContainsAnyExcept("0123456789abcdef")))
            return Reject(request, "invalid_host_identity", "Invalid host identity format.");

        foreach (var payload in new[] { lookupOnly ? default : request.Params, request.FallbackCreateParams, request.FallbackUpdateParams })
        {
            if (payload.ValueKind != JsonValueKind.Object) continue;
            if (payload.EnumerateObject().Any(p => !p.NameEquals("tags") && SameScalar(p.Name, "tags")))
                return Reject(request, "invalid_tags", "Host tags must use the canonical tags property.");
            if (!payload.TryGetProperty("tags", out var tags)) continue;
            if (tags.ValueKind != JsonValueKind.Array)
                return Reject(request, "invalid_tags", "Host tags must be an array.");
            if (tags.EnumerateArray().Any(item => IsIdentityTag(item) || IsDisabledTag(item)))
                return Reject(request, "reserved_host_tag", "The host identity tag is writer-owned.");
        }

        return null;
    }

    private async Task<(ZabbixHostLookupInfo[] Hosts, ZabbixProcessingResult? Error)> ResolveTargetsAsync(
        ZabbixRequestDocument request, bool byIdentity, bool update, CancellationToken cancellationToken)
    {
        // Never forward the converter's name filter as a mutation target.
        var ids = byIdentity ? [] : ReadMutationHostIds(request).OfType<string>().Distinct().ToArray();
        var query = new Dictionary<string, object>
        {
            ["output"] = new[] { "hostid", "host", "name", "status" },
            ["selectTags"] = new[] { "tag", "value" }
        };
        if (byIdentity)
        {
            query["tags"] = new[] { new { tag = IdentityTag, value = request.Identity, @operator = 1 } };
            query["limit"] = 2;
        }
        else
        {
            query["hostids"] = ids;
        }

        if (update)
        {
            query["selectInterfaces"] = new[] { "interfaceid", "type", "main", "useip", "ip", "dns", "port" };
            query["selectHostGroups"] = new[] { "groupid", "name" };
            query["selectParentTemplates"] = new[] { "templateid" };
            query["selectMacros"] = new[] { "hostmacroid", "macro", "value", "description", "type" };
            query["selectInventory"] = "extend";
        }

        var (hosts, lookupError) = await LookupHostsAsync(request, query, cancellationToken);
        if (lookupError is not null) return ([], lookupError);
        if (byIdentity && hosts.Length > 1)
            return ([], Reject(request, "host_identity_ambiguous", "Multiple hosts have the same identity; manual reconciliation required."));
        if (!byIdentity && (hosts.Length != ids.Length || !ids.ToHashSet().SetEquals(hosts.Select(h => h.HostId))))
            return ([], update
                ? Reject(request, "host_binding_not_found", "Stored Zabbix host ID could not be verified. Check the binding and access rights.")
                : Reject(request, "host_not_found", "Could not verify all requested Zabbix host IDs."));

        foreach (var host in hosts)
        {
            var protection = RejectProtectedAggregateHost(request, host);
            if (protection is not null) return ([], protection);

            var markers = host.Tags.Where(IsIdentityTag).ToArray();
            if (!byIdentity && markers.Length == 0 && update) continue;
            if (markers.Length != 1 || request.Identity is null
                || ReadString(markers[0], "tag") != IdentityTag || ReadString(markers[0], "value") != request.Identity)
                return ([], Reject(request, "host_identity_conflict", "Host identity could not be verified; manual reconciliation required."));
        }

        return (hosts, null);
    }

    private static bool IsIdentityTag(JsonElement item) =>
        string.Equals(ReadString(item, "tag")?.Trim(), IdentityTag, StringComparison.OrdinalIgnoreCase);

    private async Task<ZabbixProcessingResult> MissingFallbackAsync(
        ZabbixRequestDocument request, CancellationToken cancellationToken)
    {
        if (request.IsUpdateFallback && request.CreateOnUpdateWhenMissing)
        {
            if (request.FallbackCreateParams.ValueKind != JsonValueKind.Object)
                return Reject(request, "missing_create_payload", "Fallback host.create params are missing.");
            if (!ZabbixHostNames.Valid(ReadString(request.FallbackCreateParams, "host"),
                ReadString(request.FallbackCreateParams, "name")))
                return Reject(request, "invalid_host_name", "Cannot create a host with invalid technical or visible name.");
            var create = requestReader.Read(request.EntityId, BuildHostCreateRequestJson(request));
            return await CreateHostAsync(create, cancellationToken, request.Host);
        }

        var error = await CheckNamesAsync(request, null, request.Host, cancellationToken);
        return error ?? Reject(request, "host_not_found", "No Zabbix host with the requested identity was found.");
    }

    private async Task<ZabbixProcessingResult> CreateHostAsync(
        ZabbixRequestDocument request, CancellationToken cancellationToken, string? lookupHost = null)
    {
        var shape = ZabbixRequestValidator.ValidateShape(request);
        if (!shape.IsValid) return ValidationFailure(request, shape);
        var error = await CheckNamesAsync(request, null, lookupHost, cancellationToken);
        if (error is not null) return error;

        var root = JsonNode.Parse(request.RawJson)!.AsObject();
        var parameters = root["params"]!.AsObject();
        var tags = (parameters["tags"] ??= new JsonArray()).AsArray();
        tags.Add(new JsonObject { ["tag"] = IdentityTag, ["value"] = request.Identity });
        var tagged = requestReader.Read(request.EntityId, root.ToJsonString());
        tagged.CorrelationId = request.CorrelationId;
        return await ExecuteValidatedAsync(tagged, cancellationToken);
    }

    private async Task<ZabbixProcessingResult?> CheckNamesAsync(
        ZabbixRequestDocument request, string? allowedId, string? lookupHost, CancellationToken cancellationToken)
    {
        var payload = request.IsUpdateFallback ? request.FallbackUpdateParams : request.Params;
        var host = ReadString(payload, "host");
        var name = ReadString(payload, "name");
        if (request.Method.Equals("host.create", StringComparison.OrdinalIgnoreCase) && string.IsNullOrWhiteSpace(name))
            name = host;

        foreach (var (field, values) in new[] { ("host", new[] { host, lookupHost }), ("name", new[] { name }) })
        {
            var candidates = values.Where(value => !string.IsNullOrWhiteSpace(value)).Distinct().ToArray();
            if (candidates.Length == 0) continue;
            var (hosts, error) = await LookupHostsAsync(request, new
            {
                output = new[] { "hostid" },
                filter = new Dictionary<string, string?[]> { [field] = candidates }
            }, cancellationToken, identifiersOnly: true);
            if (error is not null) return error;
            if (hosts.Any(host => host.HostId != allowedId))
                return Reject(request, "host_name_conflict", "Zabbix name belongs to another host; manual reconciliation required.");
        }
        return null;
    }

    private async Task<(ZabbixHostLookupInfo[] Hosts, ZabbixProcessingResult? Error)> LookupHostsAsync(
        ZabbixRequestDocument request, object parameters, CancellationToken cancellationToken, bool identifiersOnly = false)
    {
        var json = JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0", method = "host.get", @params = parameters, id = request.Id
        });
        ZabbixApiCallResult result;
        try
        {
            result = await zabbixClient.ExecuteAsync(requestReader.Read(request.EntityId, json), cancellationToken);
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            throw new InvalidOperationException($"host.get failed before mutation: {ex.Message}", ex);
        }
        if (!result.Success)
            return ([], Reject(request, result.ErrorCode ?? "host_lookup_failed", $"host.get failed before mutation: {result.ErrorMessage}"));

        // Only a well-formed empty array establishes absence and permits create.
        try
        {
            using var document = JsonDocument.Parse(result.ResponseJson ?? "", new JsonDocumentOptions { AllowDuplicateProperties = false });
            var root = document.RootElement;
            if (ZabbixClient.MatchesEnvelope(root, request.Id) && !root.TryGetProperty("error", out _)
                && root.TryGetProperty("result", out var rows) && rows.ValueKind == JsonValueKind.Array
                && rows.EnumerateArray().All(row => IsValidLookupRow(row, identifiersOnly)))
                return (ReadHostLookupInfos(rows), null);
        }
        catch (JsonException)
        {
            // Never treat an unreadable response as an empty search.
        }
        return ([], Reject(request, "invalid_host_lookup", "host.get returned an invalid or incomplete response."));
    }

    private static bool IsValidLookupRow(JsonElement row, bool identifiersOnly)
    {
        if (ReadString(row, "hostid") is not { Length: > 0 } id || !id.All(char.IsAsciiDigit) || id[0] == '0')
            return false;
        return identifiersOnly || (row.TryGetProperty("host", out var host) && host.ValueKind == JsonValueKind.String
            && !string.IsNullOrWhiteSpace(host.GetString())
            && row.TryGetProperty("name", out var name) && name.ValueKind == JsonValueKind.String
            && row.TryGetProperty("tags", out var tags) && tags.ValueKind == JsonValueKind.Array
            && tags.EnumerateArray().All(tag => tag.ValueKind == JsonValueKind.Object
                && tag.TryGetProperty("tag", out var key) && key.ValueKind == JsonValueKind.String
                && !string.IsNullOrWhiteSpace(key.GetString())
                && tag.TryGetProperty("value", out var value) && value.ValueKind == JsonValueKind.String));
    }

    private async Task<ZabbixProcessingResult> ExecuteValidatedAsync(
        ZabbixRequestDocument request, CancellationToken cancellationToken)
    {
        var shape = ZabbixRequestValidator.ValidateShape(request);
        if (!shape.IsValid) return ValidationFailure(request, shape);
        var protection = ValidateProtectedHostPayload(request);
        if (protection is not null) return protection;

        request = await dynamicHostGroupResolver.ResolveAsync(request, cancellationToken);
        var validation = await requestValidator.ValidateAsync(request, cancellationToken);
        if (!validation.IsValid) return ValidationFailure(request, validation);

        logger.LogBasic(debugLoggingOptions, "Sending validated Zabbix API request {Method}", request.Method);
        var apiResult = await zabbixClient.ExecuteAsync(request, cancellationToken);
        return ZabbixProcessingResult.FromApiResult(request, apiResult);
    }

    private static ZabbixProcessingResult Reject(ZabbixRequestDocument request, string code, string message) =>
        ZabbixProcessingResult.FromValidationError(request, code, message, [], [], []);

    private static ZabbixProcessingResult ValidationFailure(ZabbixRequestDocument request, ZabbixValidationResult validation) =>
        ZabbixProcessingResult.FromValidationError(
            request, validation.PrimaryErrorCode(), validation.PrimaryErrorMessage(),
            validation.MissingHostGroups.ToArray(), validation.MissingTemplates.ToArray(),
            validation.MissingTemplateGroups.ToArray());

    private ZabbixProcessingResult? ValidateProtectedHostPayload(ZabbixRequestDocument request)
    {
        if (!processingOptions.Value.ProtectManagedAggregateHosts
            || !IsHostCreateOrUpdateRequest(request)
            || request.Params.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        var violation = FindProtectedHostViolation(
            ReadString(request.Params, "hostid"),
            ReadString(request.Params, "host"),
            ReadString(request.Params, "name"),
            ReadObjectArray(request.Params, "tags"));

        return violation is null ? null : RejectProtectedHost(request, violation);
    }

    private ZabbixProcessingResult? RejectProtectedAggregateHost(
        ZabbixRequestDocument request,
        ZabbixHostLookupInfo hostInfo)
    {
        var violation = FindProtectedHostViolation(
            hostInfo.HostId,
            hostInfo.Host,
            hostInfo.Name,
            hostInfo.Tags);

        return violation is null ? null : RejectProtectedHost(request, violation);
    }

    private ZabbixProcessingResult RejectProtectedHost(
        ZabbixRequestDocument request,
        ProtectedHostViolation violation)
    {
        var method = string.Equals(request.Method, "host.get", StringComparison.OrdinalIgnoreCase)
            && !string.IsNullOrWhiteSpace(request.FallbackForMethod)
                ? request.FallbackForMethod
                : request.Method;
        logger.LogWarning("Blocked Zabbix mutation for protected aggregate host");

        return ZabbixProcessingResult.FromValidationError(
            request,
            "protected_aggregate_host",
            $"Refusing {method} for protected aggregate Zabbix host {FormatProtectedHost(violation)}: {violation.Reason}.",
            [],
            [],
            []);
    }

    private ProtectedHostViolation? FindProtectedHostViolation(
        string? hostId,
        string? host,
        string? name,
        IReadOnlyCollection<JsonElement> tags)
    {
        var options = processingOptions.Value;
        if (!options.ProtectManagedAggregateHosts)
        {
            return null;
        }

        foreach (var protectedHostName in options.ProtectedHostNames ?? [])
        {
            if (string.IsNullOrWhiteSpace(protectedHostName))
            {
                continue;
            }

            if (SameScalar(host, protectedHostName) || SameScalar(name, protectedHostName))
            {
                return new ProtectedHostViolation(
                    $"protected host name '{protectedHostName}'",
                    hostId,
                    host,
                    name);
            }
        }

        foreach (var tag in tags)
        {
            if (tag.ValueKind != JsonValueKind.Object)
            {
                continue;
            }

            var tagName = ReadString(tag, "tag");
            if (string.IsNullOrWhiteSpace(tagName))
            {
                continue;
            }

            foreach (var protectedTag in options.ProtectedHostTags ?? [])
            {
                if (string.IsNullOrWhiteSpace(protectedTag.Tag)
                    || !SameScalar(tagName, protectedTag.Tag))
                {
                    continue;
                }

                var expectedValue = protectedTag.Value;
                var actualValue = ReadString(tag, "value");
                if (!string.IsNullOrWhiteSpace(expectedValue)
                    && !SameScalar(actualValue, expectedValue))
                {
                    continue;
                }

                var marker = string.IsNullOrWhiteSpace(expectedValue)
                    ? protectedTag.Tag
                    : $"{protectedTag.Tag}={expectedValue}";
                return new ProtectedHostViolation(
                    $"protected host tag '{marker}'",
                    hostId,
                    host,
                    name);
            }
        }

        return null;
    }

    private static string FormatProtectedHost(ProtectedHostViolation violation)
    {
        if (!string.IsNullOrWhiteSpace(violation.Host))
        {
            return $"'{violation.Host}'";
        }

        if (!string.IsNullOrWhiteSpace(violation.Name))
        {
            return $"'{violation.Name}'";
        }

        return violation.HostId is null ? "<new>" : $"hostid {violation.HostId}";
    }

    private static bool IsDirectUpdateRequest(ZabbixRequestDocument request)
    {
        return string.Equals(request.Method, "host.update", StringComparison.OrdinalIgnoreCase)
            && request.Params.ValueKind == JsonValueKind.Object;
    }

    private static bool IsHostCreateOrUpdateRequest(ZabbixRequestDocument request)
    {
        return string.Equals(request.Method, "host.create", StringComparison.OrdinalIgnoreCase)
            || string.Equals(request.Method, "host.update", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsHostUpdateOrDeleteRequest(ZabbixRequestDocument request)
    {
        return string.Equals(request.Method, "host.update", StringComparison.OrdinalIgnoreCase)
            || string.Equals(request.Method, "host.delete", StringComparison.OrdinalIgnoreCase);
    }

    private static IEnumerable<string?> ReadMutationHostIds(ZabbixRequestDocument request)
    {
        if (string.Equals(request.Method, "host.update", StringComparison.OrdinalIgnoreCase)
            && request.Params.ValueKind == JsonValueKind.Object)
        {
            yield return ReadString(request.Params, "hostid");
            yield break;
        }

        if (string.Equals(request.Method, "host.delete", StringComparison.OrdinalIgnoreCase)
            && request.Params.ValueKind == JsonValueKind.Array)
        {
            foreach (var hostId in request.Params.EnumerateArray())
            {
                yield return ReadScalar(hostId);
            }
        }
    }

    private static ZabbixHostLookupInfo[] ReadHostLookupInfos(JsonElement rows)
    {
        return rows.EnumerateArray().Select(host => new ZabbixHostLookupInfo(
            ReadString(host, "hostid")!,
            ReadString(host, "host"),
            ReadString(host, "name"),
            ReadString(host, "status"),
            ReadInterfaces(host),
            ReadTemplateIds(host),
            ReadObjectArray(host, host.TryGetProperty("hostgroups", out _) ? "hostgroups" : "groups"),
            ReadObjectArray(host, "tags"),
            ReadObjectArray(host, "macros"),
            ReadObject(host, "inventory"))).ToArray();
    }

    private static JsonElement[] ReadObjectArray(JsonElement value, string propertyName)
    {
        if (!value.TryGetProperty(propertyName, out var array)
            || array.ValueKind != JsonValueKind.Array)
        {
            return [];
        }

        return array.EnumerateArray()
            .Where(item => item.ValueKind == JsonValueKind.Object)
            .Select(item => item.Clone())
            .ToArray();
    }

    private static JsonElement ReadObject(JsonElement value, string propertyName)
    {
        return value.TryGetProperty(propertyName, out var nested)
            && nested.ValueKind == JsonValueKind.Object
                ? nested.Clone()
                : default;
    }

    private static ZabbixInterfaceLookupInfo[] ReadInterfaces(JsonElement host)
    {
        if (!host.TryGetProperty("interfaces", out var interfaces)
            || interfaces.ValueKind != JsonValueKind.Array)
        {
            return [];
        }

        var result = new List<ZabbixInterfaceLookupInfo>();
        foreach (var zabbixInterface in interfaces.EnumerateArray())
        {
            if (zabbixInterface.ValueKind != JsonValueKind.Object)
            {
                continue;
            }

            result.Add(new ZabbixInterfaceLookupInfo(
                InterfaceId: ReadString(zabbixInterface, "interfaceid"),
                Type: ReadString(zabbixInterface, "type"),
                Main: ReadString(zabbixInterface, "main"),
                UseIp: ReadString(zabbixInterface, "useip"),
                Ip: ReadString(zabbixInterface, "ip"),
                Dns: ReadString(zabbixInterface, "dns"),
                Port: ReadString(zabbixInterface, "port")));
        }

        return result.ToArray();
    }

    private static string[] ReadTemplateIds(JsonElement host)
    {
        foreach (var propertyName in new[] { "parentTemplates", "templates" })
        {
            if (!host.TryGetProperty(propertyName, out var templates)
                || templates.ValueKind != JsonValueKind.Array)
            {
                continue;
            }

            return templates.EnumerateArray()
                .Select(template => ReadString(template, "templateid"))
                .Where(templateId => !string.IsNullOrWhiteSpace(templateId))
                .Select(templateId => templateId!)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToArray();
        }

        return [];
    }

    private static string BuildHostUpdateRequestJson(
        ZabbixRequestDocument lookupRequest,
        JsonElement updateParams,
        ZabbixHostLookupInfo hostInfo)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartObject();
            WriteCmdbMetadata(writer, lookupRequest);
            writer.WriteString("jsonrpc", "2.0");
            writer.WriteString("method", "host.update");
            writer.WritePropertyName("params");
            writer.WriteStartObject();
            writer.WriteString("hostid", hostInfo.HostId);
            var templateIdsToClear = ReadObjectArrayValues(updateParams, "templates_clear", "templateid")
                .ToHashSet(StringComparer.OrdinalIgnoreCase);
            var recover = CanRecover(hostInfo) && ReadString(updateParams, "status") == "0";
            var tags = recover ? hostInfo.Tags.Where(tag => !IsDisabledTag(tag)).ToArray() : hostInfo.Tags;
            if (recover && !updateParams.TryGetProperty("tags", out _))
            {
                writer.WritePropertyName("tags");
                JsonSerializer.Serialize(writer, tags);
            }
            foreach (var property in updateParams.EnumerateObject())
            {
                if (string.Equals(property.Name, "status", StringComparison.OrdinalIgnoreCase)
                    && hostInfo.Status == "1" && !recover) continue;
                if (string.Equals(property.Name, "hostid", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                if (string.Equals(property.Name, "interfaces", StringComparison.OrdinalIgnoreCase)
                    && property.Value.ValueKind == JsonValueKind.Array)
                {
                    WriteInterfacesWithExistingIds(writer, property.Value, hostInfo.Interfaces);
                    continue;
                }

                if (string.Equals(property.Name, "groups", StringComparison.OrdinalIgnoreCase)
                    && property.Value.ValueKind == JsonValueKind.Array)
                {
                    WriteMergedObjectArrayByKey(writer, "groups", property.Value, hostInfo.Groups, "groupid", true);
                    continue;
                }

                if (string.Equals(property.Name, "templates", StringComparison.OrdinalIgnoreCase)
                    && property.Value.ValueKind == JsonValueKind.Array)
                {
                    WriteMergedTemplates(writer, property.Value, hostInfo.TemplateIds, templateIdsToClear);
                    continue;
                }

                if (string.Equals(property.Name, "tags", StringComparison.OrdinalIgnoreCase)
                    && property.Value.ValueKind == JsonValueKind.Array)
                {
                    WriteMergedTags(writer, property.Value, tags);
                    continue;
                }

                if (string.Equals(property.Name, "macros", StringComparison.OrdinalIgnoreCase)
                    && property.Value.ValueKind == JsonValueKind.Array)
                {
                    WriteMergedObjectArrayByKey(writer, "macros", property.Value, hostInfo.Macros, "macro", false);
                    continue;
                }

                if (string.Equals(property.Name, "inventory", StringComparison.OrdinalIgnoreCase)
                    && property.Value.ValueKind == JsonValueKind.Object)
                {
                    WriteMergedObject(writer, "inventory", hostInfo.Inventory, property.Value);
                    continue;
                }

                if (string.Equals(property.Name, "templates_clear", StringComparison.OrdinalIgnoreCase)
                    && property.Value.ValueKind == JsonValueKind.Array)
                {
                    WriteTemplatesClearWithExistingIds(writer, property.Value, hostInfo.TemplateIds);
                    continue;
                }

                property.WriteTo(writer);
            }

            writer.WriteEndObject();
            writer.WritePropertyName("id");
            lookupRequest.Id.WriteTo(writer);
            writer.WriteEndObject();
        }

        return System.Text.Encoding.UTF8.GetString(stream.ToArray());
    }

    private static string BuildHostDeleteRequestJson(ZabbixRequestDocument lookupRequest, string hostId)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartObject();
            WriteCmdbMetadata(writer, lookupRequest);
            writer.WriteString("jsonrpc", "2.0");
            writer.WriteString("method", "host.delete");
            writer.WritePropertyName("params");
            writer.WriteStartArray();
            writer.WriteStringValue(hostId);
            writer.WriteEndArray();
            writer.WritePropertyName("id");
            lookupRequest.Id.WriteTo(writer);
            writer.WriteEndObject();
        }

        return System.Text.Encoding.UTF8.GetString(stream.ToArray());
    }

    private static string BuildHostCreateRequestJson(ZabbixRequestDocument lookupRequest)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartObject();
            WriteCmdbMetadata(writer, lookupRequest, "createOnUpdateWhenMissing");
            writer.WriteString("jsonrpc", "2.0");
            writer.WriteString("method", "host.create");
            writer.WritePropertyName("params");
            lookupRequest.FallbackCreateParams.WriteTo(writer);
            writer.WritePropertyName("id");
            lookupRequest.Id.WriteTo(writer);
            writer.WriteEndObject();
        }

        return System.Text.Encoding.UTF8.GetString(stream.ToArray());
    }

    private static void WriteCmdbMetadata(
        Utf8JsonWriter writer,
        ZabbixRequestDocument request,
        string? fallbackSource = null)
    {
        writer.WritePropertyName("cmdb2monitoring");
        writer.WriteStartObject();
        WriteOptionalString(writer, "identity", request.Identity);
        WriteOptionalString(writer, "correlationId", request.CorrelationId);
        WriteOptionalString(writer, "recalculationId", request.RecalculationId);
        writer.WriteBoolean("configuredHostNaming", request.ConfiguredHostNaming);
        WriteOptionalString(writer, "entityId", request.EntityId);
        WriteOptionalString(writer, "sourceCardId", request.SourceCardId ?? request.EntityId);
        WriteOptionalString(writer, "sourceClass", request.SourceClass);
        WriteOptionalString(writer, "sourceCode", request.SourceCode);
        WriteOptionalString(writer, "host", request.Host);
        WriteOptionalString(writer, "hostProfile", request.HostProfileName);
        WriteOptionalString(writer, "rulesVersion", request.RulesVersion);
        WriteOptionalString(writer, "schemaVersion", request.SchemaVersion);
        writer.WriteBoolean("isMainProfile", request.IsMainProfile);
        if (!string.IsNullOrWhiteSpace(fallbackSource))
        {
            writer.WriteString("fallbackSource", fallbackSource);
        }

        writer.WriteEndObject();
    }

    private static void WriteOptionalString(Utf8JsonWriter writer, string propertyName, string? value)
    {
        if (!string.IsNullOrWhiteSpace(value))
        {
            writer.WriteString(propertyName, value);
        }
    }

    private static void WriteInterfacesWithExistingIds(
        Utf8JsonWriter writer,
        JsonElement interfaces,
        IReadOnlyList<ZabbixInterfaceLookupInfo> existingInterfaces)
    {
        writer.WritePropertyName("interfaces");
        writer.WriteStartArray();

        var index = 0;
        foreach (var zabbixInterface in interfaces.EnumerateArray())
        {
            if (zabbixInterface.ValueKind != JsonValueKind.Object)
            {
                zabbixInterface.WriteTo(writer);
                index++;
                continue;
            }

            writer.WriteStartObject();
            var interfaceId = FindMatchingInterfaceId(zabbixInterface, existingInterfaces, index);
            if (!string.IsNullOrWhiteSpace(interfaceId))
            {
                writer.WriteString("interfaceid", interfaceId);
            }

            foreach (var property in zabbixInterface.EnumerateObject())
            {
                if (string.Equals(property.Name, "interfaceid", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                property.WriteTo(writer);
            }

            writer.WriteEndObject();
            index++;
        }

        writer.WriteEndArray();
    }

    private static void WriteMergedObjectArrayByKey(
        Utf8JsonWriter writer,
        string propertyName,
        JsonElement desiredObjects,
        IReadOnlyCollection<JsonElement> existingObjects,
        string keyName,
        bool preserveExistingAsKeyOnly)
    {
        var desiredByKey = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        var desiredKeyOrder = new List<string>();
        var desiredWithoutKey = new List<JsonElement>();
        foreach (var desired in desiredObjects.EnumerateArray())
        {
            if (desired.ValueKind != JsonValueKind.Object)
            {
                desiredWithoutKey.Add(desired.Clone());
                continue;
            }

            var key = ReadString(desired, keyName);
            if (string.IsNullOrWhiteSpace(key))
            {
                desiredWithoutKey.Add(desired.Clone());
                continue;
            }

            if (!desiredByKey.ContainsKey(key))
            {
                desiredKeyOrder.Add(key);
            }

            desiredByKey[key] = desired.Clone();
        }

        writer.WritePropertyName(propertyName);
        writer.WriteStartArray();
        foreach (var existing in existingObjects)
        {
            var key = ReadString(existing, keyName);
            if (string.IsNullOrWhiteSpace(key) || desiredByKey.ContainsKey(key))
            {
                continue;
            }

            if (preserveExistingAsKeyOnly)
            {
                WriteKeyOnlyObject(writer, keyName, key);
            }
            else
            {
                existing.WriteTo(writer);
            }
        }

        foreach (var key in desiredKeyOrder)
        {
            desiredByKey[key].WriteTo(writer);
        }

        foreach (var desired in desiredWithoutKey)
        {
            desired.WriteTo(writer);
        }

        writer.WriteEndArray();
    }

    private static void WriteMergedTemplates(
        Utf8JsonWriter writer,
        JsonElement desiredTemplates,
        IReadOnlyCollection<string> existingTemplateIds,
        IReadOnlySet<string> templateIdsToClear)
    {
        var desiredById = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        var desiredIdOrder = new List<string>();
        var desiredWithoutId = new List<JsonElement>();
        foreach (var desired in desiredTemplates.EnumerateArray())
        {
            if (desired.ValueKind != JsonValueKind.Object)
            {
                desiredWithoutId.Add(desired.Clone());
                continue;
            }

            var templateId = ReadString(desired, "templateid");
            if (string.IsNullOrWhiteSpace(templateId))
            {
                desiredWithoutId.Add(desired.Clone());
                continue;
            }

            if (!desiredById.ContainsKey(templateId))
            {
                desiredIdOrder.Add(templateId);
            }

            desiredById[templateId] = desired.Clone();
        }

        writer.WritePropertyName("templates");
        writer.WriteStartArray();
        foreach (var templateId in existingTemplateIds)
        {
            if (string.IsNullOrWhiteSpace(templateId)
                || templateIdsToClear.Contains(templateId)
                || desiredById.ContainsKey(templateId))
            {
                continue;
            }

            WriteKeyOnlyObject(writer, "templateid", templateId);
        }

        foreach (var templateId in desiredIdOrder)
        {
            if (!templateIdsToClear.Contains(templateId))
            {
                desiredById[templateId].WriteTo(writer);
            }
        }

        foreach (var desired in desiredWithoutId)
        {
            desired.WriteTo(writer);
        }

        writer.WriteEndArray();
    }

    private static void WriteMergedTags(
        Utf8JsonWriter writer,
        JsonElement desiredTags,
        IReadOnlyCollection<JsonElement> existingTags)
    {
        var desiredByKey = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        var desiredKeyOrder = new List<string>();
        foreach (var desired in desiredTags.EnumerateArray())
        {
            var key = TagKey(desired);
            if (string.IsNullOrWhiteSpace(key))
            {
                key = $"raw:{desired.GetRawText()}";
            }

            if (!desiredByKey.ContainsKey(key))
            {
                desiredKeyOrder.Add(key);
            }

            desiredByKey[key] = desired.Clone();
        }

        writer.WritePropertyName("tags");
        writer.WriteStartArray();
        foreach (var existing in existingTags)
        {
            var key = TagKey(existing);
            if (string.IsNullOrWhiteSpace(key) || desiredByKey.ContainsKey(key))
            {
                continue;
            }

            existing.WriteTo(writer);
        }

        foreach (var key in desiredKeyOrder)
        {
            desiredByKey[key].WriteTo(writer);
        }

        writer.WriteEndArray();
    }

    private static void WriteMergedObject(
        Utf8JsonWriter writer,
        string propertyName,
        JsonElement existingObject,
        JsonElement desiredObject)
    {
        writer.WritePropertyName(propertyName);
        if (existingObject.ValueKind != JsonValueKind.Object)
        {
            desiredObject.WriteTo(writer);
            return;
        }

        writer.WriteStartObject();
        var desiredNames = desiredObject.EnumerateObject()
            .Select(property => property.Name)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var property in existingObject.EnumerateObject())
        {
            if (!desiredNames.Contains(property.Name))
            {
                property.WriteTo(writer);
            }
        }

        foreach (var property in desiredObject.EnumerateObject())
        {
            property.WriteTo(writer);
        }

        writer.WriteEndObject();
    }

    private static void WriteTemplatesClearWithExistingIds(
        Utf8JsonWriter writer,
        JsonElement templatesClear,
        IReadOnlyCollection<string> existingTemplateIds)
    {
        var requestedTemplateIds = templatesClear.EnumerateArray()
            .Select(template => ReadString(template, "templateid"))
            .Where(templateId => !string.IsNullOrWhiteSpace(templateId))
            .Select(templateId => templateId!)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (requestedTemplateIds.Count == 0 || existingTemplateIds.Count == 0)
        {
            return;
        }

        var templateIdsToClear = existingTemplateIds
            .Where(requestedTemplateIds.Contains)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToArray();
        if (templateIdsToClear.Length == 0)
        {
            return;
        }

        writer.WritePropertyName("templates_clear");
        writer.WriteStartArray();
        foreach (var templateId in templateIdsToClear)
        {
            writer.WriteStartObject();
            writer.WriteString("templateid", templateId);
            writer.WriteEndObject();
        }

        writer.WriteEndArray();
    }

    private static void WriteKeyOnlyObject(Utf8JsonWriter writer, string keyName, string value)
    {
        writer.WriteStartObject();
        writer.WriteString(keyName, value);
        writer.WriteEndObject();
    }

    private static string? FindMatchingInterfaceId(
        JsonElement zabbixInterface,
        IReadOnlyList<ZabbixInterfaceLookupInfo> existingInterfaces,
        int index)
    {
        var type = ReadString(zabbixInterface, "type");
        var useIp = ReadString(zabbixInterface, "useip");
        var ip = ReadString(zabbixInterface, "ip");
        var dns = ReadString(zabbixInterface, "dns");
        var port = ReadString(zabbixInterface, "port");

        var exact = existingInterfaces.FirstOrDefault(item =>
            SameScalar(item.Type, type)
            && SameScalar(item.UseIp, useIp)
            && SameScalar(item.Ip, ip)
            && SameScalar(item.Dns, dns)
            && SameScalar(item.Port, port));
        if (!string.IsNullOrWhiteSpace(exact?.InterfaceId))
        {
            return exact.InterfaceId;
        }

        var sameAddress = existingInterfaces.FirstOrDefault(item =>
            SameScalar(item.Type, type)
            && SameScalar(item.Port, port)
            && (!string.IsNullOrWhiteSpace(ip) && SameScalar(item.Ip, ip)
                || !string.IsNullOrWhiteSpace(dns) && SameScalar(item.Dns, dns)));
        if (!string.IsNullOrWhiteSpace(sameAddress?.InterfaceId))
        {
            return sameAddress.InterfaceId;
        }

        return index == 0 ? existingInterfaces.FirstOrDefault()?.InterfaceId : null;
    }

    private static string TagKey(JsonElement tag)
    {
        var tagName = ReadString(tag, "tag");
        if (string.IsNullOrWhiteSpace(tagName))
        {
            return string.Empty;
        }

        return $"{tagName}\u001f{ReadString(tag, "value") ?? string.Empty}";
    }

    private static bool SameScalar(string? left, string? right)
    {
        return string.Equals(left ?? string.Empty, right ?? string.Empty, StringComparison.OrdinalIgnoreCase);
    }

    private static string? ReadString(JsonElement element, string propertyName)
    {
        return element.ValueKind == JsonValueKind.Object && element.TryGetProperty(propertyName, out var value)
            ? ReadScalar(value)
            : null;
    }

    private static IEnumerable<string> ReadObjectArrayValues(
        JsonElement element,
        string arrayPropertyName,
        string valuePropertyName)
    {
        if (element.ValueKind != JsonValueKind.Object
            || !element.TryGetProperty(arrayPropertyName, out var values)
            || values.ValueKind != JsonValueKind.Array)
        {
            yield break;
        }

        foreach (var value in values.EnumerateArray())
        {
            var scalar = ReadString(value, valuePropertyName);
            if (!string.IsNullOrWhiteSpace(scalar))
            {
                yield return scalar;
            }
        }
    }

    private static string? ReadScalar(JsonElement value)
    {
        return value.ValueKind switch
        {
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Number => value.GetRawText(),
            JsonValueKind.True => bool.TrueString,
            JsonValueKind.False => bool.FalseString,
            _ => null
        };
    }

    private sealed record ZabbixHostLookupInfo(
        string HostId,
        string? Host,
        string? Name,
        string? Status,
        ZabbixInterfaceLookupInfo[] Interfaces,
        string[] TemplateIds,
        JsonElement[] Groups,
        JsonElement[] Tags,
        JsonElement[] Macros,
        JsonElement Inventory);

    private sealed record ProtectedHostViolation(
        string Reason,
        string? HostId,
        string? Host,
        string? Name);

    private sealed record ZabbixInterfaceLookupInfo(
        string? InterfaceId,
        string? Type,
        string? Main,
        string? UseIp,
        string? Ip,
        string? Dns,
        string? Port);

    private async Task PublishStateAndCommitAsync(
        ConsumeResult<string, string> consumed,
        IConsumer<string, string> consumer,
        ZabbixProcessingResult result,
        CancellationToken cancellationToken)
    {
        var deliveryResult = await responsePublisher.PublishAsync(result, consumed, cancellationToken);
        try
        {
            await bindingEventPublisher.PublishAsync(result, consumed, cancellationToken);
        }
        catch (Exception ex)
        {
            logger.LogError(
                "Failed to publish Zabbix binding event ({ExceptionType}); Zabbix response stays committed to avoid duplicate Zabbix writes",
                ex.GetType().Name);
        }

        await stateStore.WriteAsync(new ProcessingStateDocument(
            LastEntityId: result.EntityId,
            LastMethod: result.Method,
            LastInputTopic: consumed.Topic,
            LastInputPartition: consumed.Partition.Value,
            LastInputOffset: consumed.Offset.Value,
            LastOutputTopic: deliveryResult.Topic,
            OutputPublished: true,
            ZabbixRequestSent: result.ZabbixRequestSent,
            Success: result.Success,
            ErrorCode: result.PublicErrorCode,
            ProcessedAt: result.ProcessedAt), cancellationToken);

        consumer.Commit(consumed);
        metrics.Increment(result.Success ? "zabbix_request_success" : "zabbix_request_failed");
    }

    private async Task DelayBeforeNextObjectAsync(CancellationToken cancellationToken)
    {
        if (processingOptions.Value.DelayBetweenObjectsMs <= 0)
        {
            return;
        }

        await Task.Delay(TimeSpan.FromMilliseconds(processingOptions.Value.DelayBetweenObjectsMs), cancellationToken);
    }
}
