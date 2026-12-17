using System.Text.Json;
using System.Text.Json.Nodes;
using CmdbKafka2Zabbix.Conversion;
using CmdbKafka2Zabbix.Configuration;
using CmdbKafka2Zabbix.Processing;
using CmdbKafka2Zabbix.Rules;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using ZabbixRequests2Api.Zabbix;

var conditionsOnly = args is ["--conditions-only"];
var repositoryRoot = args.Length > 0 && !conditionsOnly
    ? Path.GetFullPath(args[0])
    : FindRepositoryRoot(Directory.GetCurrentDirectory());

var errors = new List<string>();
var warnings = new List<string>();

ValidateConditionCases(repositoryRoot, errors);
ValidateProfileScopedRuleContract(errors);
if (conditionsOnly)
{
    foreach (var error in errors) Console.Error.WriteLine(error);
    if (errors.Count == 0) Console.WriteLine("Condition and profile validation passed.");
    return errors.Count == 0 ? 0 : 1;
}

foreach (var (json, valid) in new[]
{
    ("""{"selectionStrategies":{"templates":"firstMatch","tags":"allMatches","hostStatuses":"firstMatch"}}""", true),
    ("""{"selectionStrategies":null}""", false),
    ("""{"selectionStrategies":{"templates":"first"}}""", false),
    ("""{"selectionStrategies":{"proxies":"allMatches"}}""", false),
    ("""{"selectionStrategies":{"typo":"firstMatch"}}""", false),
    ("""{"hostProfiles":[{"enabled":false,"selectionStrategies":{"hostStatuses":"allMatches"}}]}""", false),
    ("""{"hostProfiles":[{"enabled":false,"selectionStrategies":{"templates":"allMatches"}}]}""", true)
})
{
    var document = JsonSerializer.Deserialize<ConversionRulesDocument>(json, JsonSerializerOptions.Web)!;
    var issues = ConversionRulesSchemaValidator.Validate(json, document);
    if (issues.Any(error => error.Contains("selectionStrategies", StringComparison.Ordinal)) == valid)
        errors.Add($"Unexpected selection strategy validation: {json}.");
}

static void ValidateConditionCases(string repositoryRoot, List<string> errors)
{
    using var cases = JsonDocument.Parse(File.ReadAllText(Path.Combine(repositoryRoot, "tests/condition-cases.json")));
    foreach (var item in cases.RootElement.EnumerateArray())
    {
        if (item.TryGetProperty("rules", out var rulesJson))
        {
            var rules = rulesJson.Deserialize<ConversionRulesDocument>(JsonSerializerOptions.Web)!;
            var findings = ConversionRulesSchemaValidator.Validate(rulesJson.GetRawText(), rules);
            var expectedError = item.GetProperty("error").GetString();
            if (expectedError is null ? findings.Count != 0 : !findings.Any(error => error.Contains(expectedError, StringComparison.Ordinal)))
                errors.Add($"Profile condition failed: {item}; validation: {string.Join("; ", findings)}");
            continue;
        }

        var input = item.GetProperty("expression");
        if (item.TryGetProperty("invalidType", out var property))
        {
            try
            {
                input.Deserialize<ConditionExpression>(JsonSerializerOptions.Web);
                errors.Add($"Unexpectedly deserialized invalid operand: {input}");
            }
            catch (JsonException ex) when (ex.Path == "$." + property.GetString()) { }
            continue;
        }
        var expression = input.Deserialize<ConditionExpression>(JsonSerializerOptions.Web)!;
        var fields = item.GetProperty("fields").Deserialize<Dictionary<string, string>>()!;
        var expected = item.GetProperty("expected").Deserialize<bool?>();
        var document = new ConversionRulesDocument
        {
            MonitoringSuppressionRules = [new SuppressionRule { When = new RuleCondition { Expression = expression } }]
        };
        var issues = ConversionRulesSchemaValidator.Validate("{}", document);
        var match = item.TryGetProperty("runtime", out var runtime) ? runtime.GetBoolean() : expected;
        if (issues.Count > 0 != (expected is null) ||
            (match is not null && ConditionEvaluator.Matches(expression, key => fields.GetValueOrDefault(key)) != match))
            errors.Add($"Condition failed: {item}; validation: {string.Join("; ", issues)}");
    }
}

var services = new[]
{
    new ServiceDefinition("cmdbwebhooks2kafka", "src/cmdbwebhooks2kafka", ServiceKind.Webhook),
    new ServiceDefinition("cmdbkafka2zabbix", "src/cmdbkafka2zabbix", ServiceKind.Converter),
    new ServiceDefinition("zabbixrequests2api", "src/zabbixrequests2api", ServiceKind.ZabbixApi),
    new ServiceDefinition("zabbixbindings2cmdbuild", "src/zabbixbindings2cmdbuild", ServiceKind.BindingWriter)
};

var configs = new Dictionary<(string Service, string Environment), JsonObject>();
foreach (var service in services)
{
    var baseConfig = LoadJsonObject(Path.Combine(repositoryRoot, service.RelativePath, "appsettings.json"), errors);
    var developmentConfig = LoadJsonObject(Path.Combine(repositoryRoot, service.RelativePath, "appsettings.Development.json"), errors);
    if (baseConfig is null || developmentConfig is null)
    {
        continue;
    }

    configs[(service.Name, "base")] = baseConfig;
    configs[(service.Name, "development")] = Merge(baseConfig, developmentConfig);

    ValidateServiceConfig(service, "base", baseConfig, repositoryRoot, errors, warnings);
    ValidateServiceConfig(service, "development", configs[(service.Name, "development")], repositoryRoot, errors, warnings);
    ValidateNoEmbeddedSecrets(service, baseConfig, "base", errors);
    ValidateNoEmbeddedSecrets(service, developmentConfig, "Development", errors);
}

ValidateTopicChain(configs, "base", errors);
ValidateTopicChain(configs, "development", errors);
ValidateRulesFile(repositoryRoot, errors);
ValidateEventRoutingRuleContract(errors);
await ValidateKafkaConsumerReadiness(errors);
await ValidateRulesArtifactFailureClassification(errors);
await ValidateRulesArtifactSameTimestamp(repositoryRoot, errors);
await ValidateRulesStatusEndpoint(errors);
ValidateProductionRulesStarter(repositoryRoot, errors);
ValidateDevelopmentRulesStarter(repositoryRoot, errors);
await ValidateRulesT4Rendering(repositoryRoot, errors);
await ValidateHostIdentity(repositoryRoot, errors);
if (ActiveRulesHaveHostProfiles(repositoryRoot, "main", "separate-profile-1", "separate-profile-2"))
{
    await ValidateC2MTestMultiProfileConversion(repositoryRoot, errors);
}

if (ActiveRulesHaveServerWindowsFixture(repositoryRoot))
{
    await ValidateServerOsHostGroupConversion(repositoryRoot, errors);
}

if (ActiveRulesHaveMonitoringSuppressionFixture(repositoryRoot))
{
    await ValidateMonitoringSuppressionConversion(repositoryRoot, errors);
}

await ValidateDynamicLeafTargetsAttachToCurrentZabbixRequest(repositoryRoot, errors);
ValidateArchitectureArtifacts(repositoryRoot, errors);

foreach (var warning in warnings)
{
    Console.WriteLine($"WARN: {warning}");
}

if (errors.Count > 0)
{
    Console.Error.WriteLine("Configuration validation failed:");
    foreach (var error in errors)
    {
        Console.Error.WriteLine($"- {error}");
    }

    return 1;
}

Console.WriteLine("Configuration validation passed.");
return 0;

static string FindRepositoryRoot(string startDirectory)
{
    var current = new DirectoryInfo(startDirectory);
    while (current is not null)
    {
        if (File.Exists(Path.Combine(current.FullName, "cmdb2monitoring.slnx")))
        {
            return current.FullName;
        }

        current = current.Parent;
    }

    throw new DirectoryNotFoundException("Cannot find repository root with cmdb2monitoring.slnx.");
}

static async Task ValidateRulesArtifactFailureClassification(List<string> errors)
{
    var directory = Path.Combine(Path.GetTempPath(), $"cmdb2monitoring-rules-status-{Guid.NewGuid():N}");
    Directory.CreateDirectory(directory);
    try
    {
        async Task ExpectFailureAsync(string rulesFilePath, string expectedCode, string scenario)
        {
            var provider = new GitConversionRulesProvider(
                Options.Create(new ConversionRulesOptions
                {
                    BaseDirectory = directory,
                    RepositoryPath = directory,
                    RulesFilePath = rulesFilePath
                }),
                NullLogger<GitConversionRulesProvider>.Instance);
            try
            {
                await provider.GetStatusAsync(CancellationToken.None);
                errors.Add($"Rules artifact diagnostic {scenario} did not fail.");
            }
            catch (RulesArtifactException ex) when (ex.FailureCode != expectedCode)
            {
                errors.Add($"Rules artifact diagnostic {scenario} returned '{ex.FailureCode}' instead of '{expectedCode}'.");
            }
            catch (RulesArtifactException)
            {
            }
            catch (Exception ex)
            {
                errors.Add($"Rules artifact diagnostic {scenario} returned unexpected {ex.GetType().Name}.");
            }
        }

        await ExpectFailureAsync("missing.json", RulesArtifactFailureCodes.FileMissing, "missing file");
        await File.WriteAllTextAsync(Path.Combine(directory, "invalid.json"), "{ invalid");
        await ExpectFailureAsync("invalid.json", RulesArtifactFailureCodes.Invalid, "invalid JSON");
        await ExpectFailureAsync("../outside.json", RulesArtifactFailureCodes.PathInvalid, "path outside base directory");
        if (OperatingSystem.IsLinux() && !string.Equals(Environment.UserName, "root", StringComparison.OrdinalIgnoreCase))
        {
            var unreadablePath = Path.Combine(directory, "unreadable.json");
            await File.WriteAllTextAsync(unreadablePath, "{}");
            var originalMode = File.GetUnixFileMode(unreadablePath);
            try
            {
                File.SetUnixFileMode(unreadablePath, UnixFileMode.None);
                await ExpectFailureAsync("unreadable.json", RulesArtifactFailureCodes.FileUnreadable, "unreadable file");
            }
            finally
            {
                File.SetUnixFileMode(unreadablePath, originalMode);
            }
        }

        var expectedCodes = new[]
        {
            RulesArtifactFailureCodes.FileMissing,
            RulesArtifactFailureCodes.FileUnreadable,
            RulesArtifactFailureCodes.Invalid,
            RulesArtifactFailureCodes.PathInvalid,
            RulesArtifactFailureCodes.StatusFailed
        };
        if (expectedCodes.Any(code => !RulesArtifactFailureCodes.IsKnown(code)))
        {
            errors.Add("Rules artifact diagnostic allowlist is incomplete.");
        }
    }
    finally
    {
        Directory.Delete(directory, recursive: true);
    }
}

static async Task ValidateRulesStatusEndpoint(List<string> errors)
{
    async Task<(int StatusCode, string Body, CapturingLogger<RulesStatusEndpoint> Logger)> InvokeAsync(
        Exception? exception = null,
        bool includeBearer = true,
        string statusToken = "rules-token")
    {
        var context = new DefaultHttpContext();
        context.Response.Body = new MemoryStream();
        context.RequestServices = new ServiceCollection().AddLogging().AddRouting().BuildServiceProvider();
        if (includeBearer)
        {
            context.Request.Headers.Authorization = "Bearer rules-token";
        }

        var logger = new CapturingLogger<RulesStatusEndpoint>();
        var result = await RulesStatusEndpoint.HandleAsync(
            context,
            new StatusRulesProvider(exception),
            Options.Create(new ServiceOptions
            {
                Name = "cmdbkafka2zabbix",
                RulesReloadToken = statusToken
            }),
            Options.Create(new ConversionRulesOptions
            {
                RulesFilePath = "rules/customer.json",
                ReadFromGit = false
            }),
            logger,
            CancellationToken.None);
        await result.ExecuteAsync(context);
        context.Response.Body.Position = 0;
        using var reader = new StreamReader(context.Response.Body);
        return (context.Response.StatusCode, await reader.ReadToEndAsync(), logger);
    }

    var unauthorized = await InvokeAsync(includeBearer: false);
    if (unauthorized.StatusCode != StatusCodes.Status401Unauthorized)
    {
        errors.Add("Rules status endpoint must reject a missing bearer token.");
    }

    var tokenMissing = await InvokeAsync(statusToken: string.Empty);
    if (tokenMissing.StatusCode != StatusCodes.Status503ServiceUnavailable)
    {
        errors.Add("Rules status endpoint must fail closed when no status token is configured.");
    }

    foreach (var code in new[]
    {
        RulesArtifactFailureCodes.FileMissing,
        RulesArtifactFailureCodes.FileUnreadable,
        RulesArtifactFailureCodes.Invalid,
        RulesArtifactFailureCodes.PathInvalid
    })
    {
        var response = await InvokeAsync(new RulesArtifactException(
            code,
            "read_file",
            "rules/customer.json",
            "/app/rules/customer.json",
            new UnauthorizedAccessException("private details")));
        var responseCode = ReadElementString(JsonDocument.Parse(response.Body).RootElement, "code");
        if (response.StatusCode != StatusCodes.Status503ServiceUnavailable
            || !string.Equals(responseCode, code, StringComparison.Ordinal))
        {
            errors.Add($"Rules status endpoint must return 503 with '{code}'.");
        }
        if (response.Body.Contains("/app/rules", StringComparison.Ordinal)
            || response.Body.Contains("private details", StringComparison.Ordinal))
        {
            errors.Add("Rules status endpoint must not expose artifact paths or exception details.");
        }
        if (response.Logger.Exceptions.Any(ex => ex is not null))
        {
            errors.Add("Rules status endpoint must not emit raw exceptions into operational logs.");
        }
        if (!response.Logger.Entries.Any(entry => entry.TryGetValue("RulesArtifactFailureCode", out var loggedCode)
            && string.Equals(loggedCode?.ToString(), code, StringComparison.Ordinal)
            && entry.ContainsKey("RulesArtifactFailureStage")
            && entry.ContainsKey("RulesArtifactConfiguredPath")
            && entry.ContainsKey("RulesArtifactResolvedPath")
            && entry.ContainsKey("RulesArtifactExceptionType")))
        {
            errors.Add($"Rules status endpoint must log structured fields for '{code}'.");
        }
    }

    var unexpected = await InvokeAsync(new InvalidOperationException("private unexpected detail"));
    var unexpectedCode = ReadElementString(JsonDocument.Parse(unexpected.Body).RootElement, "code");
    if (unexpected.StatusCode != StatusCodes.Status503ServiceUnavailable
        || !string.Equals(unexpectedCode, RulesArtifactFailureCodes.StatusFailed, StringComparison.Ordinal))
    {
        errors.Add("Rules status endpoint must map unexpected failures to rules_status_failed.");
    }
}

static async Task ValidateRulesArtifactSameTimestamp(string repositoryRoot, List<string> errors)
{
    var directory = Path.Combine(Path.GetTempPath(), $"rules-cache-{Guid.NewGuid():N}");
    Directory.CreateDirectory(directory);
    try
    {
        var path = Path.Combine(directory, "rules.json");
        var original = await File.ReadAllTextAsync(Path.Combine(repositoryRoot, "rules/cmdbuild-to-zabbix-host-create.production-empty.json"));
        await File.WriteAllTextAsync(path, original);
        var timestamp = File.GetLastWriteTimeUtc(path);
        var provider = new GitConversionRulesProvider(Options.Create(new ConversionRulesOptions
        {
            BaseDirectory = directory, RepositoryPath = directory, RulesFilePath = "rules.json"
        }), NullLogger<GitConversionRulesProvider>.Instance);
        var before = await provider.GetStatusAsync(CancellationToken.None);
        var replacement = JsonNode.Parse(original)!.AsObject();
        replacement["rulesVersion"] = "same-timestamp-new-version";
        var next = Path.Combine(directory, "replacement.json");
        await File.WriteAllTextAsync(next, replacement.ToJsonString());
        File.SetLastWriteTimeUtc(next, timestamp);
        File.Move(next, path, overwrite: true);
        var after = await provider.GetStatusAsync(CancellationToken.None);
        if (after.ContentSha256 == before.ContentSha256 || after.RulesVersion != "same-timestamp-new-version")
        {
            errors.Add("Rules artifact cache must detect atomic replacement with unchanged timestamp.");
        }
    }
    finally
    {
        Directory.Delete(directory, recursive: true);
    }
}

static JsonObject? LoadJsonObject(string path, List<string> errors)
{
    if (!File.Exists(path))
    {
        errors.Add($"Missing JSON config: {Relative(path)}");
        return null;
    }

    try
    {
        var node = JsonNode.Parse(File.ReadAllText(path));
        if (node is JsonObject jsonObject)
        {
            return jsonObject;
        }

        errors.Add($"JSON root must be an object: {Relative(path)}");
        return null;
    }
    catch (JsonException ex)
    {
        errors.Add($"Invalid JSON in {Relative(path)}: {ex.Message}");
        return null;
    }
}

static JsonObject Merge(JsonObject baseConfig, JsonObject overrideConfig)
{
    var result = (JsonObject)baseConfig.DeepClone();
    foreach (var (key, overrideValue) in overrideConfig)
    {
        if (overrideValue is JsonObject overrideObject
            && result[key] is JsonObject baseObject)
        {
            result[key] = Merge(baseObject, overrideObject);
            continue;
        }

        result[key] = overrideValue?.DeepClone();
    }

    return result;
}

static void ValidateServiceConfig(
    ServiceDefinition service,
    string environment,
    JsonObject config,
    string repositoryRoot,
    List<string> errors,
    List<string> warnings)
{
    var context = $"{service.Name}:{environment}";
    RequireNonEmpty(config, "Service:Name", context, errors);
    RequireRoute(config, "Service:HealthRoute", context, errors);
    ValidateSecrets(config, context, errors);
    ValidateHostSecurity(config, context, errors);
    ValidateElkLogging(config, context, errors);

    switch (service.Kind)
    {
        case ServiceKind.Webhook:
            RequireRoute(config, "CmdbWebhook:Route", context, errors);
            RequireNonEmpty(config, "CmdbWebhook:Source", context, errors);
            ValidateCmdbWebhookAuthorization(config, environment, context, errors, warnings);
            ValidateStringArray(config, "CmdbWebhook:EventTypeFields", context, errors);
            ValidateStringArray(config, "CmdbWebhook:EntityTypeFields", context, errors);
            ValidateStringArray(config, "CmdbWebhook:EntityIdFields", context, errors);
            ValidateKafkaClient(config, "Kafka", context, errors, requireGroup: false);
            ValidateTopicSuffix(config, "Kafka:Topic", environment, context, errors);
            break;
        case ServiceKind.Converter:
            ValidateKafkaClient(config, "Kafka:Input", context, errors, requireGroup: true);
            ValidateKafkaClient(config, "Kafka:Output", context, errors, requireGroup: false);
            ValidateTopicSuffix(config, "Kafka:Input:Topic", environment, context, errors);
            ValidateTopicSuffix(config, "Kafka:Output:Topic", environment, context, errors);
            ValidateDeadLetter(config, "DeadLetter", environment, context, errors);
            ValidateConversionRules(config, service, repositoryRoot, context, errors);
            ValidateCmdbuildResolver(config, context, errors);
            ValidateProcessingState(config, context, errors);
            ValidateWorker(config, context, errors);
            break;
        case ServiceKind.ZabbixApi:
            ValidateKafkaClient(config, "Kafka:Input", context, errors, requireGroup: true);
            ValidateKafkaClient(config, "Kafka:Output", context, errors, requireGroup: false);
            ValidateKafkaClient(config, "Kafka:BindingOutput", context, errors, requireGroup: false);
            ValidateTopicSuffix(config, "Kafka:Input:Topic", environment, context, errors);
            ValidateTopicSuffix(config, "Kafka:Output:Topic", environment, context, errors);
            ValidateTopicSuffix(config, "Kafka:BindingOutput:Topic", environment, context, errors);
            ValidateDeadLetter(config, "DeadLetter", environment, context, errors);
            ValidateZabbix(config, context, errors, warnings);
            ValidateProcessing(config, context, errors);
            ValidateProcessingState(config, context, errors);
            ValidateWorker(config, context, errors);
            break;
        case ServiceKind.BindingWriter:
            ValidateKafkaClient(config, "Kafka:Input", context, errors, requireGroup: true);
            ValidateTopicSuffix(config, "Kafka:Input:Topic", environment, context, errors);
            ValidateCmdbuildBinding(config, context, errors);
            ValidateProcessingState(config, context, errors);
            ValidateWorker(config, context, errors);
            break;
    }
}

static void ValidateKafkaClient(
    JsonObject config,
    string sectionPath,
    string context,
    List<string> errors,
    bool requireGroup)
{
    RequireNonEmpty(config, $"{sectionPath}:BootstrapServers", context, errors);
    RequireNonEmpty(config, $"{sectionPath}:Topic", context, errors);
    RequireNonEmpty(config, $"{sectionPath}:ClientId", context, errors);
    if (requireGroup)
    {
        RequireNonEmpty(config, $"{sectionPath}:GroupId", context, errors);
    }

    var protocol = GetString(config, $"{sectionPath}:SecurityProtocol");
    if (string.IsNullOrWhiteSpace(protocol))
    {
        errors.Add($"{context} {sectionPath}:SecurityProtocol is required.");
    }
    else if (!IsOneOf(protocol, "Plaintext", "Ssl", "SaslPlaintext", "SaslSsl"))
    {
        errors.Add($"{context} {sectionPath}:SecurityProtocol has unsupported value '{protocol}'.");
    }

    var saslMechanism = GetString(config, $"{sectionPath}:SaslMechanism");
    if (!string.IsNullOrWhiteSpace(saslMechanism)
        && !IsOneOf(saslMechanism, "Gssapi", "Plain", "ScramSha256", "ScramSha512", "OAuthBearer"))
    {
        errors.Add($"{context} {sectionPath}:SaslMechanism has unsupported value '{saslMechanism}'.");
    }

    if (protocol?.Contains("Sasl", StringComparison.OrdinalIgnoreCase) == true)
    {
        RequireNonEmpty(config, $"{sectionPath}:Username", context, errors);
        RequireNonEmpty(config, $"{sectionPath}:Password", context, errors);
    }
}

static void ValidateElkLogging(JsonObject config, string context, List<string> errors)
{
    var enabled = GetBool(config, "ElkLogging:Enabled");
    if (enabled != true)
    {
        return;
    }

    var mode = GetString(config, "ElkLogging:Mode");
    if (string.IsNullOrWhiteSpace(mode)
        || !IsOneOf(mode, "Kafka", "Elk", "Both", "Elasticsearch"))
    {
        errors.Add($"{context} ElkLogging:Mode has unsupported value '{mode}'.");
    }

    var kafkaEnabled = GetBool(config, "ElkLogging:Kafka:Enabled");
    if (kafkaEnabled == true || string.Equals(mode, "Kafka", StringComparison.OrdinalIgnoreCase))
    {
        ValidateKafkaClient(config, "ElkLogging:Kafka", context, errors, requireGroup: false);
        RequireNonEmpty(config, "ElkLogging:Kafka:MinimumLevel", context, errors);
        RequireNonEmpty(config, "ElkLogging:Kafka:ServiceName", context, errors);
        RequireNonEmpty(config, "ElkLogging:Kafka:Environment", context, errors);
    }
}

static void ValidateSecrets(JsonObject config, string context, List<string> errors)
{
    var provider = GetString(config, "Secrets:Provider") ?? "None";
    if (!IsOneOf(provider, "None", "IndeedPamAapm"))
    {
        errors.Add($"{context} Secrets:Provider has unsupported value '{provider}'.");
    }

    if (string.Equals(provider, "IndeedPamAapm", StringComparison.OrdinalIgnoreCase))
    {
        RequireNonEmpty(config, "Secrets:IndeedPamAapm:BaseUrl", context, errors);
        RequireNonEmpty(config, "Secrets:IndeedPamAapm:PasswordEndpointPath", context, errors);
        RequirePositiveInt(config, "Secrets:IndeedPamAapm:TimeoutMs", context, errors);
    }
}

static void ValidateHostSecurity(JsonObject config, string context, List<string> errors)
{
    if (GetBool(config, "HostSecurity:AllowWildcardAllowedHosts") is null)
    {
        errors.Add($"{context} HostSecurity:AllowWildcardAllowedHosts must be configured as a boolean switch.");
    }
}

static void ValidateConversionRules(
    JsonObject config,
    ServiceDefinition service,
    string repositoryRoot,
    string context,
    List<string> errors)
{
    RequireNonEmpty(config, "ConversionRules:RepositoryPath", context, errors);
    RequireNonEmpty(config, "ConversionRules:RulesFilePath", context, errors);
    RequireNonEmpty(config, "ConversionRules:TemplateEngine", context, errors);
    RequireNonEmpty(config, "ConversionRules:TemplateName", context, errors);
    if (GetBool(config, "ConversionRules:ReadFromGit") is null)
    {
        errors.Add($"{context} ConversionRules:ReadFromGit must be configured as a boolean switch.");
    }

    if (GetBool(config, "ConversionRules:RequireTrustedArtifactInProduction") is null)
    {
        errors.Add($"{context} ConversionRules:RequireTrustedArtifactInProduction must be configured as a boolean switch.");
    }

    var serviceDirectory = Path.Combine(repositoryRoot, service.RelativePath);
    var configuredRepository = GetString(config, "ConversionRules:RepositoryPath") ?? ".";
    var rulesFilePath = GetString(config, "ConversionRules:RulesFilePath") ?? string.Empty;
    var rulesFullPath = Path.GetFullPath(Path.Combine(serviceDirectory, configuredRepository, rulesFilePath));
    if (!File.Exists(rulesFullPath))
    {
        errors.Add($"{context} ConversionRules file does not exist: {Relative(rulesFullPath)}");
    }
}

static void ValidateCmdbuildResolver(JsonObject config, string context, List<string> errors)
{
    RequireCmdbuildApiV4(config, context, errors, requireBaseUrl: false);
    RequirePositiveInt(config, "Cmdbuild:RequestTimeoutMs", context, errors);
    RequireIntRange(config, "Cmdbuild:MaxPathDepth", 2, 5, context, errors);
    RequireNonEmpty(config, "Cmdbuild:MainHostIdAttributeName", context, errors);
    RequireNonEmpty(config, "Cmdbuild:BindingClassName", context, errors);
    RequirePositiveInt(config, "Cmdbuild:BindingLookupLimit", context, errors);
    RequireNonNegativeInt(config, "Cmdbuild:LookupCacheTtlSeconds", context, errors);
    ValidateHttpResilience(config, "Cmdbuild:Resilience", context, errors);
}

static void ValidateZabbix(JsonObject config, string context, List<string> errors, List<string> warnings)
{
    RequireNonEmpty(config, "Zabbix:ApiEndpoint", context, errors);
    var authMode = GetString(config, "Zabbix:AuthMode");
    if (string.IsNullOrWhiteSpace(authMode)
        || !IsOneOf(authMode, "None", "Token", "Login", "LoginOrToken"))
    {
        errors.Add($"{context} Zabbix:AuthMode has unsupported value '{authMode}'.");
    }

    RequirePositiveInt(config, "Zabbix:RequestTimeoutMs", context, errors);
    RequireNonNegativeInt(config, "Zabbix:HostGroupCacheTtlSeconds", context, errors);
    RequireNonNegativeInt(config, "Zabbix:TemplateCacheTtlSeconds", context, errors);
    ValidateHttpResilience(config, "Zabbix:Resilience", context, errors);
    foreach (var switchPath in new[]
    {
        "Zabbix:ValidateHostGroups",
        "Zabbix:ValidateTemplates",
        "Zabbix:ValidateTemplateGroups",
        "Zabbix:ValidateTemplateCompatibility",
        "Zabbix:AllowDynamicHostGroupCreate"
    })
    {
        if (GetBool(config, switchPath) is null)
        {
            errors.Add($"{context} {switchPath} must be configured as a boolean switch.");
        }
    }

    if (GetBool(config, "Zabbix:ValidateTemplates") == false
        && GetBool(config, "Zabbix:ValidateTemplateCompatibility") == true)
    {
        warnings.Add($"{context} enables Zabbix:ValidateTemplateCompatibility, but Zabbix:ValidateTemplates is disabled.");
    }

    if (IsOneOf(authMode ?? string.Empty, "Token")
        && string.IsNullOrWhiteSpace(GetString(config, "Zabbix:ApiToken")))
    {
        warnings.Add($"{context} uses Token auth but Zabbix:ApiToken is empty; provide it through env/secret storage.");
    }
}

static void ValidateProcessing(JsonObject config, string context, List<string> errors)
{
    RequireNonNegativeInt(config, "Processing:DelayBetweenObjectsMs", context, errors);
    RequirePositiveInt(config, "Processing:MaxRetryAttempts", context, errors);
    RequireNonNegativeInt(config, "Processing:RetryDelayMs", context, errors);
    RequireNonNegativeInt(config, "Processing:RetryMaxDelayMs", context, errors);
    var retryDelayMs = GetInt(config, "Processing:RetryDelayMs");
    var retryMaxDelayMs = GetInt(config, "Processing:RetryMaxDelayMs");
    if (retryDelayMs is not null && retryMaxDelayMs is not null && retryMaxDelayMs < retryDelayMs)
    {
        errors.Add($"{context} Processing:RetryMaxDelayMs must be greater than or equal to Processing:RetryDelayMs.");
    }

    var multiplier = GetDouble(config, "Processing:RetryBackoffMultiplier");
    if (multiplier is null || multiplier < 1)
    {
        errors.Add($"{context} Processing:RetryBackoffMultiplier must be greater than or equal to 1.");
    }

    var jitter = GetDouble(config, "Processing:RetryJitterRatio");
    if (jitter is null || jitter is < 0 or > 1)
    {
        errors.Add($"{context} Processing:RetryJitterRatio must be from 0 to 1.");
    }
}

static void ValidateProcessingState(JsonObject config, string context, List<string> errors)
{
    RequireNonEmpty(config, "ProcessingState:FilePath", context, errors);
    var filePath = GetString(config, "ProcessingState:FilePath") ?? string.Empty;
    if (!filePath.StartsWith("state/", StringComparison.OrdinalIgnoreCase))
    {
        errors.Add($"{context} ProcessingState:FilePath should be under state/: {filePath}");
    }
}

static void ValidateDeadLetter(
    JsonObject config,
    string sectionPath,
    string environment,
    string context,
    List<string> errors)
{
    var enabled = GetBool(config, $"{sectionPath}:Enabled");
    if (enabled is null)
    {
        errors.Add($"{context} {sectionPath}:Enabled must be configured as a boolean switch.");
    }

    if (enabled == true)
    {
        RequireNonEmpty(config, $"{sectionPath}:Topic", context, errors);
        ValidateTopicSuffix(config, $"{sectionPath}:Topic", environment, context, errors);
    }
}

static void ValidateWorker(JsonObject config, string context, List<string> errors)
{
    var replicaMode = GetString(config, "Worker:ReplicaMode");
    if (string.IsNullOrWhiteSpace(replicaMode)
        || !IsOneOf(replicaMode, "SingleActive", "ExternalState"))
    {
        errors.Add($"{context} Worker:ReplicaMode must be SingleActive or ExternalState.");
    }

    RequirePositiveInt(config, "Worker:ExpectedReplicas", context, errors);
    var expectedReplicas = GetInt(config, "Worker:ExpectedReplicas");
    var allowMultiple = GetBool(config, "Worker:AllowMultipleActiveReplicas");
    if (allowMultiple is null)
    {
        errors.Add($"{context} Worker:AllowMultipleActiveReplicas must be configured as a boolean switch.");
    }

    if (string.Equals(replicaMode, "SingleActive", StringComparison.OrdinalIgnoreCase)
        && expectedReplicas > 1
        && allowMultiple != true)
    {
        errors.Add($"{context} Worker ReplicaMode=SingleActive allows only one expected replica unless Worker:AllowMultipleActiveReplicas=true.");
    }

    RequirePositiveInt(config, "Worker:ShutdownTimeoutSeconds", context, errors);
}

static void ValidateTopicChain(
    Dictionary<(string Service, string Environment), JsonObject> configs,
    string environment,
    List<string> errors)
{
    if (!configs.TryGetValue(("cmdbwebhooks2kafka", environment), out var webhook)
        || !configs.TryGetValue(("cmdbkafka2zabbix", environment), out var converter)
        || !configs.TryGetValue(("zabbixrequests2api", environment), out var zabbixApi)
        || !configs.TryGetValue(("zabbixbindings2cmdbuild", environment), out var bindingWriter))
    {
        return;
    }

    RequireEqual(
        GetString(webhook, "Kafka:Topic"),
        GetString(converter, "Kafka:Input:Topic"),
        $"{environment} cmdbwebhooks2kafka output topic",
        $"{environment} cmdbkafka2zabbix input topic",
        errors);
    RequireEqual(
        GetString(converter, "Kafka:Output:Topic"),
        GetString(zabbixApi, "Kafka:Input:Topic"),
        $"{environment} cmdbkafka2zabbix output topic",
        $"{environment} zabbixrequests2api input topic",
        errors);
    RequireEqual(
        GetString(zabbixApi, "Kafka:BindingOutput:Topic"),
        GetString(bindingWriter, "Kafka:Input:Topic"),
        $"{environment} zabbixrequests2api binding output topic",
        $"{environment} zabbixbindings2cmdbuild input topic",
        errors);
}

static void ValidateCmdbuildBinding(JsonObject config, string context, List<string> errors)
{
    RequireCmdbuildApiV4(config, context, errors, requireBaseUrl: true);
    RequirePositiveInt(config, "Cmdbuild:RequestTimeoutMs", context, errors);
    RequireNonEmpty(config, "Cmdbuild:MainHostIdAttributeName", context, errors);
    RequireNonEmpty(config, "Cmdbuild:BindingClassName", context, errors);
    RequirePositiveInt(config, "Cmdbuild:BindingLookupLimit", context, errors);
    ValidateHttpResilience(config, "Cmdbuild:Resilience", context, errors);
}

static void RequireCmdbuildApiV4(JsonObject config, string context, List<string> errors, bool requireBaseUrl)
{
    RequireNonEmpty(config, "Cmdbuild:ApiVersion", context, errors);
    var apiVersion = GetString(config, "Cmdbuild:ApiVersion");
    if (!string.Equals(apiVersion, "v4", StringComparison.OrdinalIgnoreCase))
    {
        errors.Add($"{context} Cmdbuild:ApiVersion must be v4.");
    }

    if (requireBaseUrl)
    {
        RequireNonEmpty(config, "Cmdbuild:BaseUrl", context, errors);
    }

    var baseUrl = GetString(config, "Cmdbuild:BaseUrl");
    if (!string.IsNullOrWhiteSpace(baseUrl)
        && !baseUrl.Contains("/services/rest/v4", StringComparison.OrdinalIgnoreCase))
    {
        errors.Add($"{context} Cmdbuild:BaseUrl must point to REST API v4.");
    }
}

static void ValidateHttpResilience(JsonObject config, string sectionPath, string context, List<string> errors)
{
    if (GetBool(config, $"{sectionPath}:Enabled") is null)
    {
        errors.Add($"{context} {sectionPath}:Enabled must be configured as a boolean switch.");
    }

    RequirePositiveInt(config, $"{sectionPath}:MaxRetryAttempts", context, errors);
    RequireNonNegativeInt(config, $"{sectionPath}:BaseDelayMs", context, errors);
    RequireNonNegativeInt(config, $"{sectionPath}:MaxDelayMs", context, errors);
    var baseDelay = GetInt(config, $"{sectionPath}:BaseDelayMs");
    var maxDelay = GetInt(config, $"{sectionPath}:MaxDelayMs");
    if (baseDelay is not null && maxDelay is not null && maxDelay < baseDelay)
    {
        errors.Add($"{context} {sectionPath}:MaxDelayMs must be greater than or equal to {sectionPath}:BaseDelayMs.");
    }

    var jitter = GetDouble(config, $"{sectionPath}:JitterRatio");
    if (jitter is null || jitter is < 0 or > 1)
    {
        errors.Add($"{context} {sectionPath}:JitterRatio must be from 0 to 1.");
    }

    RequirePositiveInt(config, $"{sectionPath}:CircuitBreakerFailureThreshold", context, errors);
    RequirePositiveInt(config, $"{sectionPath}:CircuitBreakerBreakSeconds", context, errors);
}

static void ValidateRulesFile(string repositoryRoot, List<string> errors)
{
    var rulesPath = Path.Combine(repositoryRoot, "rules/cmdbuild-to-zabbix-host-create.json");
    var rules = LoadJsonObject(rulesPath, errors);
    if (rules is null)
    {
        return;
    }

    RequireNonEmpty(rules, "schemaVersion", "rules", errors);
    RequireNonEmpty(rules, "rulesVersion", "rules", errors);
    RequireNonEmpty(rules, "name", "rules", errors);

    var routes = GetArray(rules, "eventRoutingRules");
    foreach (var eventType in new[] { "create", "update", "delete" })
    {
        if (!routes.Any(route => string.Equals(GetString(route, "eventType"), eventType, StringComparison.OrdinalIgnoreCase)))
        {
            errors.Add($"Rules file must contain eventRoutingRules entry for '{eventType}'.");
        }
    }

    RequireArray(rules, "t4Templates:hostCreateJsonRpcRequestLines", "rules", errors);
    RequireArray(rules, "t4Templates:hostUpdateJsonRpcRequestLines", "rules", errors);
    RequireArray(rules, "t4Templates:hostDeleteJsonRpcRequestLines", "rules", errors);
    RequireArray(rules, "hostProfiles", "rules", errors);
    RequireArrayNode(rules, "monitoringSuppressionRules", "rules", errors);
    RequireObject(rules, "source:fields:c2mExtraInterface1Ip", "rules", errors);
    RequireObject(rules, "source:fields:c2mExtraInterface2Ip", "rules", errors);
    RequireObject(rules, "source:fields:c2mSeparateProfile1Ip", "rules", errors);
    RequireObject(rules, "source:fields:c2mSeparateProfile2Ip", "rules", errors);
    RequireObject(rules, "source:fields:c2mAddressRefIp", "rules", errors);
    RequireObject(rules, "source:fields:c2mDeepReferenceIp", "rules", errors);
    RequireObject(rules, "source:fields:c2mDeepReferenceLookup", "rules", errors);
    RequireObject(rules, "source:fields:c2mDomainAddressFirstIp", "rules", errors);
    RequireObject(rules, "source:fields:c2mDomainAddressState", "rules", errors);
    RequireObject(rules, "source:fields:lifecycleState", "rules", errors);
    RequireObject(rules, "source:fields:monitoringPolicy", "rules", errors);
    RequireArray(rules, "templateConflictRules", "rules", errors);
    ValidateRulesConditionSchema(rulesPath, errors);
    ValidateHostProfilesForEntityClasses(rules, errors);
    ValidateDemoSourceFieldMetadata(rules, errors);
    ValidateCmdbPathSourceFields(rules, errors);

    var hostProfiles = GetArray(rules, "hostProfiles");
    if (hostProfiles.Count == 0)
    {
        errors.Add("Rules file must contain at least one hostProfiles entry.");
    }

    foreach (var profile in hostProfiles.OfType<JsonObject>())
    {
        if (string.IsNullOrWhiteSpace(GetString(profile, "name")))
        {
            errors.Add("Each hostProfiles entry must contain name.");
        }

        RequireArray(profile, "interfaces", $"hostProfile:{GetString(profile, "name") ?? "<unknown>"}", errors);
    }

    ValidateSuppressionRulesShape(rules, errors);

    var templateConflictRules = GetArray(rules, "templateConflictRules");
    foreach (var templateId in new[] { "10256", "10563" })
    {
        var conflictRule = templateConflictRules.OfType<JsonObject>().FirstOrDefault(rule =>
            GetArray(rule, "whenTemplateIds").Any(item => string.Equals(item?.GetValue<string>(), templateId, StringComparison.OrdinalIgnoreCase)));
        if (conflictRule is null)
        {
            errors.Add($"Rules file must contain template conflict rule for template {templateId}.");
            continue;
        }

        foreach (var removeTemplateId in new[] { "10564", "10001", "10081", "10561", "10562" })
        {
            if (!GetArray(conflictRule, "removeTemplateIds").Any(item => string.Equals(item?.GetValue<string>(), removeTemplateId, StringComparison.OrdinalIgnoreCase)))
            {
                errors.Add($"Rules file must remove conflicting template {removeTemplateId} when template {templateId} is selected.");
            }
        }
    }

    var icmpConflictRule = templateConflictRules.OfType<JsonObject>().FirstOrDefault(rule =>
        GetArray(rule, "whenTemplateIds").Any(item => string.Equals(item?.GetValue<string>(), "10564", StringComparison.OrdinalIgnoreCase)));
    if (icmpConflictRule is null)
    {
        errors.Add("Rules file must contain template conflict rule for ICMP Ping (10564) to clear agent templates from existing ping-only hosts.");
    }
    else
    {
        foreach (var removeTemplateId in new[] { "10001", "10081", "10561", "10562" })
        {
            if (!GetArray(icmpConflictRule, "removeTemplateIds").Any(item => string.Equals(item?.GetValue<string>(), removeTemplateId, StringComparison.OrdinalIgnoreCase)))
            {
                errors.Add($"Rules file must remove agent template {removeTemplateId} when ICMP Ping (10564) is selected.");
            }
        }
    }

    var createTemplate = string.Join('\n', GetArray(rules, "t4Templates:hostCreateJsonRpcRequestLines").Select(item => item?.GetValue<string>() ?? string.Empty));
    var updateTemplate = string.Join('\n', GetArray(rules, "t4Templates:hostUpdateJsonRpcRequestLines").Select(item => item?.GetValue<string>() ?? string.Empty));
    foreach (var template in new[] { createTemplate, updateTemplate })
    {
        if (!template.Contains("Model.Interfaces", StringComparison.Ordinal))
        {
            errors.Add("host.create and host.update T4 templates must render Model.Interfaces.");
        }
    }

    var hostGetTemplate = string.Join('\n', GetArray(rules, "t4Templates:hostGetByHostJsonRpcRequestLines").Select(item => item?.GetValue<string>() ?? string.Empty));
    foreach (var marker in new[] { "cmdb2monitoring", "hostProfile", "fallbackForMethod", "fallbackUpdateParams", "fallbackCreateParams", "createOnUpdateWhenMissing", "selectInterfaces", "selectParentTemplates", "Model.Interfaces", "Model.TemplatesToClear", "templates_clear" })
    {
        if (!hostGetTemplate.Contains(marker, StringComparison.Ordinal))
        {
            errors.Add($"hostGetByHostJsonRpcRequestLines must include '{marker}' for update/delete fallback.");
        }
    }
}

static void ValidateProductionRulesStarter(string repositoryRoot, List<string> errors)
{
    var rulesPath = Path.Combine(repositoryRoot, "rules/cmdbuild-to-zabbix-host-create.production-empty.json");
    var rules = LoadJsonObject(rulesPath, errors);
    if (rules is null)
    {
        return;
    }

    RequireNonEmpty(rules, "schemaVersion", "production rules starter", errors);
    RequireNonEmpty(rules, "rulesVersion", "production rules starter", errors);
    RequireNonEmpty(rules, "name", "production rules starter", errors);
    ValidateRulesConditionSchema(rulesPath, errors);
    if (GetArray(rules, "source:entityClasses").Count != 0)
    {
        errors.Add("Production rules starter must not declare CMDBuild classes.");
    }

    var routes = GetArray(rules, "eventRoutingRules").OfType<JsonObject>().ToArray();
    if (routes.Length == 0 || routes.Any(route => GetBool(route, "publish") != false))
    {
        errors.Add("Production rules starter must disable every event route.");
    }
}

static void ValidateDevelopmentRulesStarter(string repositoryRoot, List<string> errors)
{
    var rulesPath = Path.Combine(repositoryRoot, "rules/cmdbuild-to-zabbix-host-create.dev-empty.json");
    var rules = LoadJsonObject(rulesPath, errors);
    if (rules is null)
    {
        return;
    }

    RequireNonEmpty(rules, "schemaVersion", "development rules starter", errors);
    RequireNonEmpty(rules, "rulesVersion", "development rules starter", errors);
    RequireNonEmpty(rules, "name", "development rules starter", errors);
    ValidateRulesConditionSchema(rulesPath, errors);
}

static void ValidateCmdbPathSourceFields(JsonObject rules, List<string> errors)
{
    if (GetNode(rules, "source:fields") is not JsonObject sourceFields)
    {
        errors.Add("Rules file must contain source.fields object.");
        return;
    }

    foreach (var (fieldName, node) in sourceFields)
    {
        if (node is not JsonObject field)
        {
            errors.Add($"Rules file source field '{fieldName}' must be an object.");
            continue;
        }

        var cmdbPath = GetString(field, "cmdbPath") ?? string.Empty;
        var type = GetString(field, "type") ?? string.Empty;
        var mode = GetString(field, "resolve:mode") ?? string.Empty;
        var leafType = GetString(field, "resolve:leafType") ?? string.Empty;
        var lookupType = GetString(field, "resolve:lookupType") ?? GetString(field, "lookupType") ?? string.Empty;
        var valueMode = GetString(field, "resolve:valueMode") ?? string.Empty;
        var maxDepth = GetInt(field, "resolve:maxDepth");

        if (!string.IsNullOrWhiteSpace(mode)
            && !IsOneOf(mode, "none", "lookup", "cmdbPath", "referenceLeaf", "referenceLookupLeaf"))
        {
            errors.Add($"Rules file source field '{fieldName}' has unsupported resolve.mode '{mode}'.");
        }

        if (IsOneOf(mode, "cmdbPath", "referenceLeaf", "referenceLookupLeaf")
            && string.IsNullOrWhiteSpace(cmdbPath))
        {
            errors.Add($"Rules file source field '{fieldName}' uses resolve.mode '{mode}' but cmdbPath is empty.");
        }

        if (!string.IsNullOrWhiteSpace(cmdbPath) && string.IsNullOrWhiteSpace(GetString(field, "source")))
        {
            errors.Add($"Rules file source field '{fieldName}' defines cmdbPath but has no source webhook field.");
        }

        if ((string.Equals(type, "lookup", StringComparison.OrdinalIgnoreCase)
                || string.Equals(leafType, "lookup", StringComparison.OrdinalIgnoreCase)
                || string.Equals(mode, "lookup", StringComparison.OrdinalIgnoreCase)
                || string.Equals(mode, "referenceLookupLeaf", StringComparison.OrdinalIgnoreCase))
            && string.IsNullOrWhiteSpace(cmdbPath)
            && string.IsNullOrWhiteSpace(lookupType))
        {
            errors.Add($"Rules file source field '{fieldName}' resolves a lookup but lookupType is empty.");
        }

        if (!string.IsNullOrWhiteSpace(valueMode)
            && !IsOneOf(valueMode, "id", "code", "description", "translation", "leaf"))
        {
            errors.Add($"Rules file source field '{fieldName}' has unsupported resolve.valueMode '{valueMode}'.");
        }

        if (maxDepth is not null && (maxDepth < 2 || maxDepth > 5))
        {
            errors.Add($"Rules file source field '{fieldName}' resolve.maxDepth must be from 2 to 5.");
        }
    }
}

static void ValidateSuppressionRulesShape(JsonObject rules, List<string> errors)
{
    if (GetNode(rules, "monitoringSuppressionRules") is not JsonArray suppressionRules)
    {
        return;
    }

    foreach (var rule in suppressionRules.OfType<JsonObject>())
    {
        var name = GetString(rule, "name");
        if (string.IsNullOrWhiteSpace(name))
        {
            errors.Add("Each monitoringSuppressionRules entry must contain name.");
        }

        if (string.IsNullOrWhiteSpace(GetString(rule, "reason")))
        {
            errors.Add($"monitoringSuppressionRules entry '{name ?? "<unknown>"}' must contain reason.");
        }
    }
}

static async Task ValidateRulesT4Rendering(string repositoryRoot, List<string> errors)
{
    var rulesPath = Path.Combine(repositoryRoot, "rules/cmdbuild-to-zabbix-host-create.json");
    ConversionRulesDocument? rules;
    try
    {
        rules = JsonSerializer.Deserialize<ConversionRulesDocument>(
            File.ReadAllText(rulesPath),
            new JsonSerializerOptions(JsonSerializerDefaults.Web)
            {
                PropertyNameCaseInsensitive = true
            });
    }
    catch (Exception ex)
    {
        errors.Add($"Rules T4 validation cannot read rules document: {ex.Message}");
        return;
    }

    if (rules is null)
    {
        errors.Add("Rules T4 validation cannot read rules document.");
        return;
    }

    var renderer = new T4TemplateRenderer(Options.Create(new ConversionRulesOptions
    {
        AddDefaultDirectives = true
    }));
    var model = new ZabbixHostCreateModel
    {
        Host = "cmdb-c2mtestci-c2m-demo-001-scalar",
        VisibleName = "C2MTestCI C2M-DEMO-001-SCALAR",
        HostProfileName = "main",
        ClassName = "C2MTestCI",
        EntityId = "1001",
        Code = "C2M-DEMO-001-SCALAR",
        IpAddress = "192.168.202.2",
        DnsName = "s1.example.local",
        ZabbixHostId = "12345",
        EventType = "update",
        CurrentMethod = "host.update",
        FallbackForMethod = "host.update",
        SourceFields = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["entityId"] = "1001",
            ["code"] = "C2M-DEMO-001-SCALAR",
            ["className"] = "C2MTestCI",
            ["ipAddress"] = "192.168.202.2",
            ["hostProfile"] = "main"
        },
        Status = 0,
        InventoryMode = 0,
        Interface = new ZabbixInterfaceModel
        {
            Type = 1,
            Main = 1,
            UseIp = 1,
            Ip = "192.168.202.2",
            Port = "10050"
        },
        Interfaces =
        [
            new ZabbixInterfaceModel
            {
                Type = 1,
                Main = 1,
                UseIp = 1,
                Ip = "192.168.202.2",
                Port = "10050"
            },
            new ZabbixInterfaceModel
            {
                Type = 2,
                Main = 1,
                UseIp = 1,
                Ip = "192.168.202.102",
                Port = "161"
            }
        ],
        Groups = [new ZabbixGroupModel("Linux servers", "2")],
        Templates = [new ZabbixTemplateModel("ICMP Ping", "10564")],
        Tags = [new ZabbixTagModel("cmdb.hostProfile", "main")],
        RequestId = 1001
    };

    try
    {
        var cut = renderer.RenderSimple("<#= Model.Regex(\"code\", \"^C2M-DEMO-(\\d+)-.*$\") #>", model);
        if (!string.Equals(cut, "001", StringComparison.Ordinal))
        {
            errors.Add($"Simple template regex extraction returned '{cut}', expected '001'.");
        }

        var composed = renderer.RenderSimple("cmdb-<#= Model.Regex(\"code\", \"^C2M-DEMO-(\\d+)-.*$\", \"$1\") #>-<#= Model.Source(\"hostProfile\") #>", model);
        if (!string.Equals(composed, "cmdb-001-main", StringComparison.Ordinal))
        {
            errors.Add($"Simple template regex composition returned '{composed}', expected 'cmdb-001-main'.");
        }
    }
    catch (Exception ex)
    {
        errors.Add($"Simple template regex validation failed: {ex.Message}");
    }

    foreach (var (name, lines) in new Dictionary<string, string[]>
    {
        ["hostCreateJsonRpcRequestLines"] = rules.T4Templates.HostCreateJsonRpcRequestLines,
        ["hostUpdateJsonRpcRequestLines"] = rules.T4Templates.HostUpdateJsonRpcRequestLines,
        ["hostDeleteJsonRpcRequestLines"] = rules.T4Templates.HostDeleteJsonRpcRequestLines,
        ["hostGetByHostJsonRpcRequestLines"] = rules.T4Templates.HostGetByHostJsonRpcRequestLines
    })
    {
        try
        {
            var rendered = await renderer.RenderAsync(lines, model, CancellationToken.None);
            using var _ = JsonDocument.Parse(rendered);
        }
        catch (Exception ex)
        {
            errors.Add($"Rules T4 template '{name}' failed to render valid JSON: {ex.Message}");
        }
    }
}

static async Task ValidateHostIdentity(string repositoryRoot, List<string> errors)
{
    var namingFixture = JsonNode.Parse(File.ReadAllText(Path.Combine(repositoryRoot, "rules/cmdbuild-to-zabbix-host-create.production-empty.json")))!;
    foreach (var pair in JsonNode.Parse(File.ReadAllText(Path.Combine(repositoryRoot, "tests/identity-rules-overlay.json")))!.AsObject())
        namingFixture[pair.Key] = pair.Value?.DeepClone();
    namingFixture["source"]!["entityClasses"] = new JsonArray("Server");
    foreach (var route in namingFixture["eventRoutingRules"]!.AsArray()) route!["publish"] = true;
    var options = Options.Create(new ConversionRulesOptions { SourceId = "test-cmdb" });
    var converter = new CmdbToZabbixConverter(new T4TemplateRenderer(options), options);
    var rules = namingFixture.Deserialize<ConversionRulesDocument>(new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
    var source = new CmdbEventReader().Read(
        """{"source":"cmdbuild","eventType":"create","entityId":"2001","className":"Server","payload":{"id":"2001","className":"Server","code":"srv-01","ip_address":"192.0.2.10"}}""", rules);
    var mainNamingProfile = namingFixture["hostProfiles"]!.AsArray().First(node => node?["name"]?.GetValue<string>() == "main")!;
    foreach (var wrongTemplate in new[] { "hostDeleteJsonRpcRequestLines", "hostCreateJsonRpcRequestLines" })
    {
        var altered = namingFixture.DeepClone();
        altered["eventRoutingRules"]![1]!["templateName"] = wrongTemplate;
        var wrong = altered.Deserialize<ConversionRulesDocument>(new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        if (!ConversionRulesSchemaValidator.Validate(altered.ToJsonString(), wrong).Any(error => error.Contains("host.update")))
            errors.Add("Schema accepted mismatched update template " + wrongTemplate);
        var output = await converter.ConvertAsync(source with { EventType = "update", ZabbixHostId = "42" }, wrong, CancellationToken.None);
        if (output.Single().SkipReason != "event_route_mismatch")
            errors.Add("Rendered method mismatch was not blocked: " + wrongTemplate);
    }
    mainNamingProfile["hostNaming"] = new JsonObject { ["host"] = "${brlCIName|Code}", ["name"] = "Visible ${Code}" };
    var namedRules = namingFixture.Deserialize<ConversionRulesDocument>(new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
    var namedCreate = (await converter.ConvertAsync(source, namedRules, CancellationToken.None)).Single(result => result.ProfileName == "main");
    if (!namedCreate.ShouldPublish || namedCreate.Host != source.Code)
        errors.Add("Configured naming must use the original Code when the primary attribute is absent.");
    if (namedCreate.Value is { } namedJson && JsonNode.Parse(namedJson)?["params"]?["name"]?.GetValue<string>() != $"Visible {source.Code}")
        errors.Add("Configured naming must render the independent visible name.");

    mainNamingProfile["createOnUpdateWhenMissing"] = false;
    namingFixture["eventRoutingRules"]![0]!["publish"] = false;
    namedRules = namingFixture.Deserialize<ConversionRulesDocument>(new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
    var missingId = (await converter.ConvertAsync(source with { EventType = "update", ZabbixHostId = null }, namedRules, CancellationToken.None)).Single(result => result.ProfileName == "main");
    var recovery = JsonNode.Parse(missingId.Value ?? "{}")?["cmdb2monitoring"];
    var identity = JsonNode.Parse(namedCreate.Value ?? "{}")?["cmdb2monitoring"]?["identity"]?.GetValue<string>();
    if (identity?.Length != 67 || missingId.Method != "host.get" || !missingId.ShouldPublish
        || recovery?["identity"]?.GetValue<string>() != identity || recovery?["createOnUpdateWhenMissing"]?.GetValue<bool>() != true
        || recovery?["fallbackCreateParams"]?["host"]?.GetValue<string>() != source.Code
        || recovery?["fallbackCreateParams"]?["name"]?.GetValue<string>() != $"Visible {source.Code}")
        errors.Add("An update without an ID must allow identity recovery or creation even with create disabled and the obsolete flag false.");
    var invalid = (await converter.ConvertAsync(source with { EventType = "update", Code = "invalid/name" }, namedRules, CancellationToken.None)).Single();
    var update = JsonNode.Parse(invalid.Value ?? "{}")?["cmdb2monitoring"]?["fallbackUpdateParams"]?.AsObject();
    if (update is null || update.ContainsKey("host") || update.ContainsKey("name"))
        errors.Add("An invalid name must not prevent identity recovery without renaming.");
    namingFixture["eventRoutingRules"]![0]!["publish"] = true;

    var createOnly = namingFixture.DeepClone();
    createOnly["source"]!["hostCreateEvents"] = new JsonArray("create", "update");
    var routes = createOnly["eventRoutingRules"]!.AsArray();
    var updateRoute = routes.Single(item => item!["eventType"]!.GetValue<string>() == "update")!;
    updateRoute["publish"] = false;
    foreach (var missing in new[] { false, true })
    {
        if (missing) routes.Remove(updateRoute);
        var filtered = createOnly.Deserialize<ConversionRulesDocument>(new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        var ignored = (await converter.ConvertAsync(source with { EventType = "update" }, filtered, CancellationToken.None)).Single();
        if (ignored.ShouldPublish || ignored.SkipReason != "event_type_not_configured:update")
            errors.Add("A disabled or missing update route must not emit a Zabbix request.");
    }

    var additional = mainNamingProfile.DeepClone();
    additional["name"] = "separate-profile-1";
    additional["isMainProfile"] = false;
    namingFixture["hostProfiles"]!.AsArray().Add(additional);
    var template = namingFixture["templateSelectionRules"]![0]!.DeepClone();
    template["when"]!["expression"]!["items"]![0]!["value"] = "separate-profile-1";
    namingFixture["templateSelectionRules"]!.AsArray().Add(template);
    additional["hostNaming"] = new JsonObject { ["host"] = "extra-${Code}" };
    additional["zabbixHostIdField"] = "secondaryId";
    var withSecondary = namingFixture.Deserialize<ConversionRulesDocument>(new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
    var explicitSource = source with
    {
        EventType = "update", ZabbixHostId = "10001",
        SourceFields = new Dictionary<string, string>(source.SourceFields) { ["secondaryId"] = "10002" }
    };
    var secondary = (await converter.ConvertAsync(explicitSource, withSecondary, CancellationToken.None))
        .Single(result => result.ProfileName == "separate-profile-1");
    var secondaryRequest = JsonNode.Parse(secondary.Value ?? "{}");
    if (secondary.Method != "host.update" || secondaryRequest?["params"]?["hostid"]?.GetValue<string>() != "10002"
        || secondaryRequest?["cmdb2monitoring"]?["identity"]?.GetValue<string>() == identity)
        errors.Add("Additional host must use the explicit profile ID and an independent identity.");

    namingFixture["renameExistingHosts"] = false;
    namedRules = namingFixture.Deserialize<ConversionRulesDocument>(new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
    var noRename = (await converter.ConvertAsync(source with { EventType = "update", ZabbixHostId = "10001" }, namedRules, CancellationToken.None)).Single(result => result.ProfileName == "main");
    var noRenameParams = noRename.Value is { } updateJson ? JsonNode.Parse(updateJson)?["params"]?.AsObject() : null;
    if (noRenameParams is null || noRenameParams["hostid"]?.GetValue<string>() != "10001" || noRenameParams.ContainsKey("host") || noRenameParams.ContainsKey("name"))
        errors.Add("Disabling rename must keep the update by ID and omit both name fields.");

    namingFixture["renameExistingHosts"] = true;
    additional.AsObject().Remove("hostNaming");
    additional["hostNameTemplate"] = "srv-01";
    var collision = namingFixture.Deserialize<ConversionRulesDocument>(new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
    var conflicts = await converter.ConvertAsync(source with { EventType = "update", ZabbixHostId = "10001" }, collision, CancellationToken.None);
    if (conflicts.Count != 2 || conflicts.Any(item => item.SkipReason != "host_name_profile_conflict"))
        errors.Add("Mixed naming and fallback must detect same-name conflicts.");
}

static async Task ValidateC2MTestMultiProfileConversion(string repositoryRoot, List<string> errors)
{
    var rulesPath = Path.Combine(repositoryRoot, "rules/cmdbuild-to-zabbix-host-create.json");
    ConversionRulesDocument? rules;
    try
    {
        rules = JsonSerializer.Deserialize<ConversionRulesDocument>(
            File.ReadAllText(rulesPath),
            new JsonSerializerOptions(JsonSerializerDefaults.Web)
            {
                PropertyNameCaseInsensitive = true
            });
    }
    catch (Exception ex)
    {
        errors.Add($"Rules C2MTest multi-profile validation cannot read rules document: {ex.Message}");
        return;
    }

    if (rules is null)
    {
        errors.Add("Rules C2MTest multi-profile validation cannot read rules document.");
        return;
    }

    var message = JsonSerializer.Serialize(new
    {
        source = "cmdbuild",
        eventType = "create",
        entityType = "C2MTestCI",
        entityId = "2001",
        payload = new Dictionary<string, object?>
        {
            ["source"] = "cmdbuild",
            ["eventType"] = "create",
            ["className"] = "C2MTestCI",
            ["id"] = "2001",
            ["code"] = "C2M-DEMO-007-MULTI-IP-SAME-HOST",
            ["ip_address"] = "192.168.202.10",
            ["ExtraInterface1Ip"] = "192.168.202.101",
            ["ExtraInterface2Ip"] = "192.168.202.102",
            ["SeparateProfile1Ip"] = "192.168.202.201",
            ["SeparateProfile2Ip"] = "192.168.202.202",
            ["description"] = "C2MTestCI with main additional interfaces and separate profiles"
        }
    });

    var reader = new CmdbEventReader();
    var source = reader.Read(message, rules);
    var renderer = new T4TemplateRenderer(Options.Create(new ConversionRulesOptions
    {
        AddDefaultDirectives = true
    }));
    var converter = new CmdbToZabbixConverter(
        renderer,
        Options.Create(new ConversionRulesOptions
        {
            SourceId = "test-cmdb",
            AddDefaultDirectives = true
        }));
    var results = await converter.ConvertAsync(source, rules, CancellationToken.None);

    var publishedProfiles = results
        .Where(result => result.ShouldPublish)
        .Select(result => result.ProfileName ?? string.Empty)
        .ToHashSet(StringComparer.OrdinalIgnoreCase);

    foreach (var profileName in new[] { "main", "separate-profile-1", "separate-profile-2" })
    {
        if (!publishedProfiles.Contains(profileName))
        {
            errors.Add($"Rules C2MTest multi-profile validation expected published host profile '{profileName}'.");
        }
    }

    var mainResult = results.FirstOrDefault(result => result.ShouldPublish && string.Equals(result.ProfileName, "main", StringComparison.OrdinalIgnoreCase));
    if (mainResult?.Value is null)
    {
        errors.Add("Rules C2MTest multi-profile validation expected main profile request.");
        return;
    }

    using var mainDocument = JsonDocument.Parse(mainResult.Value);
    if (!mainDocument.RootElement.TryGetProperty("params", out var mainParams)
        || mainParams.ValueKind != JsonValueKind.Object)
    {
        errors.Add("Rules C2MTest multi-profile validation expected main profile request params.");
        return;
    }

    var mainTemplateIds = mainParams.TryGetProperty("templates", out var mainTemplates)
        && mainTemplates.ValueKind == JsonValueKind.Array
            ? mainTemplates.EnumerateArray()
                .Select(item => ReadElementString(item, "templateid"))
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Select(id => id!)
                .ToHashSet(StringComparer.Ordinal)
            : new HashSet<string>(StringComparer.Ordinal);

    if (!mainTemplateIds.Contains("10256"))
    {
        errors.Add("Rules C2MTest multi-profile validation expected main profile with extra interface IPs to use template HP iLO by SNMP (10256).");
    }

    if (mainTemplateIds.Contains("10564"))
    {
        errors.Add("Rules C2MTest multi-profile validation expected template conflict rules to remove ICMP Ping (10564) from main profile when HP iLO by SNMP is selected.");
    }

    if (mainTemplateIds.Contains("10081"))
    {
        errors.Add("Rules C2MTest multi-profile validation expected template conflict rules to remove Windows by Zabbix agent (10081) from main profile when HP iLO by SNMP is selected.");
    }

    if (!mainParams.TryGetProperty("interfaces", out var interfaces)
        || interfaces.ValueKind != JsonValueKind.Array
        || interfaces.GetArrayLength() != 3)
    {
        errors.Add("Rules C2MTest multi-profile validation expected main profile to render exactly three interfaces: ipAddress, ExtraInterface1Ip, ExtraInterface2Ip.");
    }
    else
    {
        var mainSnmpInterfaces = interfaces.EnumerateArray()
            .Where(item => item.TryGetProperty("type", out var type)
                && type.GetInt32() == 2
                && item.TryGetProperty("main", out var main)
                && main.GetInt32() == 1)
            .Count();
        if (mainSnmpInterfaces != 1)
        {
            errors.Add("Rules C2MTest multi-profile validation expected exactly one main SNMP interface among ExtraInterface1Ip/ExtraInterface2Ip.");
        }
    }

    foreach (var expectedIp in new[] { "192.168.202.10", "192.168.202.101", "192.168.202.102" })
    {
        if (interfaces.ValueKind != JsonValueKind.Array
            || !interfaces.EnumerateArray().Any(item => string.Equals(ReadElementString(item, "ip"), expectedIp, StringComparison.Ordinal)))
        {
            errors.Add($"Rules C2MTest multi-profile validation expected main profile interface IP {expectedIp}.");
        }
    }

    var updateMessage = JsonSerializer.Serialize(new
    {
        source = "cmdbuild",
        eventType = "update",
        entityType = "C2MTestCI",
        entityId = "2002",
        payload = new Dictionary<string, object?>
        {
            ["source"] = "cmdbuild",
            ["eventType"] = "update",
            ["className"] = "C2MTestCI",
            ["id"] = "2002",
            ["code"] = "C2M-DEMO-008-SEPARATE-PROFILES",
            ["ip_address"] = "192.168.203.10",
            ["SeparateProfile1Ip"] = "192.168.203.201",
            ["description"] = "C2MTestCI update with newly added separate profile address"
        }
    });
    var updateSource = reader.Read(updateMessage, rules);
    var updateResults = await converter.ConvertAsync(updateSource, rules, CancellationToken.None);
    var profileUpdate = updateResults.FirstOrDefault(result => result.ShouldPublish && string.Equals(result.ProfileName, "separate-profile-1", StringComparison.OrdinalIgnoreCase));
    if (profileUpdate?.Value is null)
    {
        errors.Add("Rules C2MTest multi-profile validation expected separate-profile-1 update fallback request.");
        return;
    }

    using var profileUpdateDocument = JsonDocument.Parse(profileUpdate.Value);
    var profileRoot = profileUpdateDocument.RootElement;
    if (!profileRoot.TryGetProperty("method", out var method) || method.GetString() != "host.get")
    {
        errors.Add("Rules C2MTest multi-profile validation expected separate-profile-1 update without hostid to render host.get fallback.");
    }

    if (!profileRoot.TryGetProperty("cmdb2monitoring", out var metadata)
        || metadata.ValueKind != JsonValueKind.Object
        || !metadata.TryGetProperty("createOnUpdateWhenMissing", out var createOnUpdateWhenMissing)
        || createOnUpdateWhenMissing.ValueKind != JsonValueKind.True
        || !metadata.TryGetProperty("fallbackCreateParams", out var createParams)
        || createParams.ValueKind != JsonValueKind.Object)
    {
        errors.Add("Rules C2MTest multi-profile validation expected separate-profile-1 update fallback metadata with createOnUpdateWhenMissing and fallbackCreateParams.");
    }
    else
    {
        if (!createParams.TryGetProperty("host", out var host) || host.GetString() != "cmdb-c2mtestci-c2m-demo-008-separate-profiles-separate-profile-1")
        {
            errors.Add("Rules C2MTest multi-profile validation expected fallbackCreateParams.host for separate-profile-1 hostProfile.");
        }

        if (!createParams.TryGetProperty("interfaces", out var createInterfaces)
            || createInterfaces.ValueKind != JsonValueKind.Array
            || createInterfaces.GetArrayLength() != 1
            || !createInterfaces[0].TryGetProperty("ip", out var profileIp)
            || profileIp.GetString() != "192.168.203.201")
        {
            errors.Add("Rules C2MTest multi-profile validation expected fallbackCreateParams with one separate profile interface IP.");
        }

        if (createParams.GetRawText().Contains("\"templateid\":\"10564\"", StringComparison.Ordinal)
            || createParams.GetRawText().Contains("\"templateid\": \"10564\"", StringComparison.Ordinal))
        {
            errors.Add("Rules C2MTest multi-profile validation expected template conflict rules to remove ICMP Ping (10564) from separate profile fallback create params when Generic by SNMP is selected.");
        }

        if (createParams.GetRawText().Contains("\"templateid\":\"10081\"", StringComparison.Ordinal)
            || createParams.GetRawText().Contains("\"templateid\": \"10081\"", StringComparison.Ordinal))
        {
            errors.Add("Rules C2MTest multi-profile validation expected template conflict rules to remove Windows by Zabbix agent (10081) from separate profile fallback create params when Generic by SNMP is selected.");
        }
    }

    if (!profileRoot.TryGetProperty("cmdb2monitoring", out var profileMetadata)
        || !profileMetadata.TryGetProperty("fallbackUpdateParams", out var updateParams)
        || updateParams.ValueKind != JsonValueKind.Object
        || !updateParams.TryGetProperty("templates_clear", out var templatesClear)
        || templatesClear.ValueKind != JsonValueKind.Array
        || !templatesClear.EnumerateArray().Any(item =>
            item.TryGetProperty("templateid", out var templateId)
            && templateId.GetString() == "10081"))
    {
        errors.Add("Rules C2MTest multi-profile validation expected fallbackUpdateParams.templates_clear to include Windows by Zabbix agent (10081) for SNMP update conflict cleanup.");
    }
}

static async Task ValidateServerOsHostGroupConversion(string repositoryRoot, List<string> errors)
{
    var rulesPath = Path.Combine(repositoryRoot, "rules/cmdbuild-to-zabbix-host-create.json");
    ConversionRulesDocument? rules;
    try
    {
        rules = JsonSerializer.Deserialize<ConversionRulesDocument>(
            File.ReadAllText(rulesPath),
            new JsonSerializerOptions(JsonSerializerDefaults.Web)
            {
                PropertyNameCaseInsensitive = true
            });
    }
    catch (Exception ex)
    {
        errors.Add($"Rules Server OS host group validation cannot read rules document: {ex.Message}");
        return;
    }

    if (rules is null)
    {
        errors.Add("Rules Server OS host group validation cannot read rules document.");
        return;
    }

    var message = JsonSerializer.Serialize(new
    {
        source = "cmdbuild",
        eventType = "create",
        entityType = "Server",
        entityId = "221156",
        payload = new Dictionary<string, object?>
        {
            ["source"] = "cmdbuild",
            ["eventType"] = "create",
            ["className"] = "Server",
            ["id"] = "221156",
            ["code"] = "server15",
            ["description"] = "Server1555",
            ["ip_address"] = "192.168.1.1",
            ["OS"] = "Windows",
            ["zabbixTag"] = "tag1"
        }
    });

    var reader = new CmdbEventReader();
    var source = reader.Read(message, rules);
    var renderer = new T4TemplateRenderer(Options.Create(new ConversionRulesOptions
    {
        AddDefaultDirectives = true
    }));
    var converter = new CmdbToZabbixConverter(
        renderer,
        Options.Create(new ConversionRulesOptions
        {
            AddDefaultDirectives = true
        }));
    var results = await converter.ConvertAsync(source, rules, CancellationToken.None);
    var serverResult = results.FirstOrDefault(result => result.ShouldPublish && string.Equals(result.ProfileName, "server-main", StringComparison.OrdinalIgnoreCase));
    if (serverResult?.Value is null)
    {
        errors.Add("Rules Server OS host group validation expected server-main host.create request for cmdb-server-server15.");
        return;
    }

    using var document = JsonDocument.Parse(serverResult.Value);
    if (!document.RootElement.TryGetProperty("params", out var parameters)
        || !parameters.TryGetProperty("host", out var host)
        || host.GetString() != "cmdb-server-server15")
    {
        errors.Add("Rules Server OS host group validation expected host name cmdb-server-server15.");
        return;
    }

    if (!parameters.TryGetProperty("groups", out var groups)
        || groups.ValueKind != JsonValueKind.Array
        || !groups.EnumerateArray().Any(item =>
            item.TryGetProperty("groupid", out var groupId)
            && groupId.GetString() == "5"))
    {
        errors.Add("Rules Server OS host group validation expected Windows Server cmdb-server-server15 to map to host group Discovered hosts (groupid 5), not only fallback Linux servers.");
    }

    if (!parameters.TryGetProperty("templates", out var templates)
        || templates.ValueKind != JsonValueKind.Array
        || !templates.EnumerateArray().Any(item =>
            item.TryGetProperty("templateid", out var templateId)
            && templateId.GetString() == "10081"))
    {
        errors.Add("Rules Server OS host group validation expected Windows Server cmdb-server-server15 to map to Windows by Zabbix agent template (10081).");
    }

    if (!parameters.TryGetProperty("tags", out var tags)
        || tags.ValueKind != JsonValueKind.Array
        || !tags.EnumerateArray().Any(item =>
            item.TryGetProperty("tag", out var tag)
            && tag.GetString() == "cmdb.os"
            && item.TryGetProperty("value", out var value)
            && value.GetString() == "Windows"))
    {
        errors.Add("Rules Server OS host group validation expected cmdb.os tag with value Windows.");
    }

    var updateMessage = JsonSerializer.Serialize(new
    {
        source = "cmdbuild",
        eventType = "update",
        entityType = "Server",
        entityId = "221156",
        payload = new Dictionary<string, object?>
        {
            ["source"] = "cmdbuild",
            ["eventType"] = "update",
            ["cmdbuildEvent"] = "card_update_after",
            ["className"] = "Server",
            ["id"] = "221156",
            ["code"] = "server15",
            ["description"] = "Server1555",
            ["ip_address"] = "192.168.1.1",
            ["OS"] = "Windows",
            ["zabbixTag"] = "tag1"
        }
    });

    var updateSource = reader.Read(updateMessage, rules);
    var updateResults = await converter.ConvertAsync(updateSource, rules, CancellationToken.None);
    var updateResult = updateResults.FirstOrDefault(result => result.ShouldPublish && string.Equals(result.ProfileName, "server-main", StringComparison.OrdinalIgnoreCase));
    if (updateResult?.Value is null)
    {
        errors.Add("Rules Server OS host group validation expected server-main host.update fallback request for cmdb-server-server15.");
        return;
    }

    using var updateDocument = JsonDocument.Parse(updateResult.Value);
    var updateRoot = updateDocument.RootElement;
    if (!updateRoot.TryGetProperty("method", out var updateMethod) || updateMethod.GetString() != "host.get")
    {
        errors.Add("Rules Server OS host group validation expected update without hostid to render host.get fallback.");
    }

    if (!updateRoot.TryGetProperty("cmdb2monitoring", out var metadata)
        || metadata.ValueKind != JsonValueKind.Object
        || !metadata.TryGetProperty("fallbackUpdateParams", out var updateParams)
        || updateParams.ValueKind != JsonValueKind.Object)
    {
        errors.Add("Rules Server OS host group validation expected update fallback metadata with fallbackUpdateParams.");
        return;
    }

    if (!updateParams.TryGetProperty("groups", out var updateGroups)
        || updateGroups.ValueKind != JsonValueKind.Array
        || !updateGroups.EnumerateArray().Any(item =>
            item.TryGetProperty("groupid", out var updateGroupId)
            && updateGroupId.GetString() == "5"))
    {
        errors.Add("Rules Server OS host group validation expected fallbackUpdateParams.groups to include Discovered hosts (groupid 5).");
    }

    if (!updateParams.TryGetProperty("templates_clear", out var templatesClear)
        || templatesClear.ValueKind != JsonValueKind.Array
        || !templatesClear.EnumerateArray().Any(item =>
            item.TryGetProperty("templateid", out var templateId)
            && templateId.GetString() == "10001"))
    {
        errors.Add("Rules Server OS host group validation expected fallbackUpdateParams.templates_clear to remove Linux by Zabbix agent (10001) before adding Windows by Zabbix agent.");
    }
}

static async Task ValidateMonitoringSuppressionConversion(string repositoryRoot, List<string> errors)
{
    var rulesPath = Path.Combine(repositoryRoot, "rules/cmdbuild-to-zabbix-host-create.json");
    ConversionRulesDocument? rules;
    try
    {
        rules = JsonSerializer.Deserialize<ConversionRulesDocument>(
            File.ReadAllText(rulesPath),
            new JsonSerializerOptions(JsonSerializerDefaults.Web)
            {
                PropertyNameCaseInsensitive = true
            });
    }
    catch (Exception ex)
    {
        errors.Add($"Rules monitoring suppression validation cannot read rules document: {ex.Message}");
        return;
    }

    if (rules is null)
    {
        errors.Add("Rules monitoring suppression validation cannot read rules document.");
        return;
    }

    var reader = new CmdbEventReader();
    var renderer = new T4TemplateRenderer(Options.Create(new ConversionRulesOptions
    {
        AddDefaultDirectives = true
    }));
    var converter = new CmdbToZabbixConverter(
        renderer,
        Options.Create(new ConversionRulesOptions
        {
            AddDefaultDirectives = true
        }));

    var suppressedMessage = JsonSerializer.Serialize(new
    {
        source = "cmdbuild",
        eventType = "create",
        entityType = "C2MTestCI",
        entityId = "9009",
        payload = new Dictionary<string, object?>
        {
            ["source"] = "cmdbuild",
            ["eventType"] = "create",
            ["className"] = "C2MTestCI",
            ["id"] = "9009",
            ["code"] = "C2M-DEMO-009-DONT-MONITOR-INSTANCE",
            ["ip_address"] = "10.20.9.10",
            ["MonitoringPolicy"] = "do_not_monitor",
            ["LifecycleState"] = "do_not_monitor"
        }
    });
    var suppressedSource = reader.Read(suppressedMessage, rules);
    var suppressedResults = await converter.ConvertAsync(suppressedSource, rules, CancellationToken.None);
    if (suppressedResults.Any(result => result.ShouldPublish))
    {
        errors.Add("Rules monitoring suppression validation expected do_not_monitor create event to publish no Zabbix request.");
    }

    if (!suppressedResults.Any(result =>
        string.Equals(result.SkipReason, "monitoring_suppressed:object-policy-do-not-monitor:object_policy_do_not_monitor", StringComparison.Ordinal)))
    {
        errors.Add("Rules monitoring suppression validation expected skip reason object_policy_do_not_monitor.");
    }

    var deleteMessage = JsonSerializer.Serialize(new
    {
        source = "cmdbuild",
        eventType = "delete",
        entityType = "C2MTestCI",
        entityId = "9009",
        payload = new Dictionary<string, object?>
        {
            ["source"] = "cmdbuild",
            ["eventType"] = "delete",
            ["className"] = "C2MTestCI",
            ["id"] = "9009",
            ["code"] = "C2M-DEMO-009-DONT-MONITOR-INSTANCE",
            ["MonitoringPolicy"] = "do_not_monitor",
            ["LifecycleState"] = "do_not_monitor"
        }
    });
    var deleteSource = reader.Read(deleteMessage, rules);
    var deleteResults = await converter.ConvertAsync(deleteSource, rules, CancellationToken.None);
    if (!deleteResults.Any(result => result.ShouldPublish))
    {
        errors.Add("Rules monitoring suppression validation expected delete event to bypass suppression and publish cleanup/fallback request.");
    }
}

static bool ActiveRulesHaveHostProfiles(string repositoryRoot, params string[] profileNames)
{
    var rules = TryLoadActiveRulesObject(repositoryRoot);
    if (rules is null)
    {
        return false;
    }

    var existingNames = GetArray(rules, "hostProfiles")
        .OfType<JsonObject>()
        .Select(profile => GetString(profile, "name"))
        .Where(name => !string.IsNullOrWhiteSpace(name))
        .ToHashSet(StringComparer.Ordinal);
    return profileNames.All(existingNames.Contains);
}

static bool ActiveRulesHaveServerWindowsFixture(string repositoryRoot)
{
    var rules = TryLoadActiveRulesObject(repositoryRoot);
    if (rules is null)
    {
        return false;
    }

    return GetArray(rules, "templateSelectionRules").OfType<JsonObject>().Any(rule =>
            RuleTargetsClass(rule, rules, "Server") && RuleHasTemplate(rule, "10081"))
        || GetArray(rules, "groupSelectionRules").OfType<JsonObject>().Any(rule =>
            RuleTargetsClass(rule, rules, "Server") && RuleHasGroup(rule, "5"))
        || GetArray(rules, "tagSelectionRules").OfType<JsonObject>().Any(rule =>
            RuleTargetsClass(rule, rules, "Server") && RuleHasTag(rule, "cmdb.os"));
}

static bool ActiveRulesHaveMonitoringSuppressionFixture(string repositoryRoot)
{
    var rules = TryLoadActiveRulesObject(repositoryRoot);
    if (rules is null)
    {
        return false;
    }

    return GetArray(rules, "monitoringSuppressionRules").OfType<JsonObject>().Any(rule =>
        string.Equals(GetString(rule, "name"), "object-policy-do-not-monitor", StringComparison.Ordinal)
        && string.Equals(GetString(rule, "reason"), "object_policy_do_not_monitor", StringComparison.Ordinal));
}

static JsonObject? TryLoadActiveRulesObject(string repositoryRoot)
{
    var rulesPath = Path.Combine(repositoryRoot, "rules/cmdbuild-to-zabbix-host-create.json");
    if (!File.Exists(rulesPath))
    {
        return null;
    }

    try
    {
        return JsonNode.Parse(File.ReadAllText(rulesPath)) as JsonObject;
    }
    catch (JsonException)
    {
        return null;
    }
}

static bool RuleHasClassMatcher(JsonObject rule, string className)
{
    var expression = rule["when"]?["expression"];
    return ConditionReferencesField(expression, "className")
        && ConditionCanMatchClass(expression, className);
}

static bool RuleTargetsClass(JsonObject rule, JsonObject rules, string className)
{
    if (RuleHasClassMatcher(rule, className))
    {
        return true;
    }

    var profileNames = ConditionExactValues(rule["when"]?["expression"], "hostProfile");
    return profileNames.Any(profileName => GetArray(rules, "hostProfiles")
        .OfType<JsonObject>()
        .Any(profile => string.Equals(GetString(profile, "name"), profileName, StringComparison.OrdinalIgnoreCase)
            && RuleHasClassMatcher(profile, className)));
}

static bool ConditionReferencesField(JsonNode? expressionNode, string fieldName)
{
    if (expressionNode is not JsonObject expression)
    {
        return false;
    }

    var operation = GetString(expression, "operator")?.ToLowerInvariant();
    if (operation is "all" or "any" or "not")
    {
        return GetArray(expression, "items").Any(item => ConditionReferencesField(item, fieldName));
    }

    return string.Equals(GetString(expression, "field"), fieldName, StringComparison.OrdinalIgnoreCase);
}

static IEnumerable<string> ConditionExactValues(JsonNode? expressionNode, string fieldName)
{
    if (expressionNode is not JsonObject expression)
    {
        return [];
    }

    var operation = GetString(expression, "operator")?.ToLowerInvariant();
    if (operation is "all" or "any" or "not")
    {
        return GetArray(expression, "items").SelectMany(item => ConditionExactValues(item, fieldName));
    }
    if (!string.Equals(GetString(expression, "field"), fieldName, StringComparison.OrdinalIgnoreCase))
    {
        return [];
    }
    if (operation == "equals" && !string.IsNullOrWhiteSpace(GetString(expression, "value")))
    {
        return [GetString(expression, "value")!];
    }
    if (operation == "regex" && !string.IsNullOrWhiteSpace(GetString(expression, "pattern")))
    {
        return RegexLiteralValues(GetString(expression, "pattern")!);
    }

    return [];
}

static bool RuleHasTemplate(JsonObject rule, string templateId)
{
    return GetArray(rule, "templates").OfType<JsonObject>().Any(template =>
        string.Equals(GetString(template, "templateid"), templateId, StringComparison.OrdinalIgnoreCase));
}

static bool RuleHasGroup(JsonObject rule, string groupId)
{
    return GetArray(rule, "groups").OfType<JsonObject>().Any(group =>
        string.Equals(GetString(group, "groupid"), groupId, StringComparison.OrdinalIgnoreCase));
}

static bool RuleHasTag(JsonObject rule, string tagName)
{
    return GetArray(rule, "tags").OfType<JsonObject>().Any(tag =>
        string.Equals(GetString(tag, "tag"), tagName, StringComparison.OrdinalIgnoreCase));
}

static async Task ValidateDynamicLeafTargetsAttachToCurrentZabbixRequest(string repositoryRoot, List<string> errors)
{
    var rulesPath = Path.Combine(repositoryRoot, "rules/cmdbuild-to-zabbix-host-create.json");
    ConversionRulesDocument? activeRules;
    try
    {
        activeRules = JsonSerializer.Deserialize<ConversionRulesDocument>(
            File.ReadAllText(rulesPath),
            new JsonSerializerOptions(JsonSerializerDefaults.Web)
            {
                PropertyNameCaseInsensitive = true
            });
    }
    catch (Exception ex)
    {
        errors.Add($"Dynamic leaf target validation cannot read active rules for T4 templates: {ex.Message}");
        return;
    }

    if (activeRules is null)
    {
        errors.Add("Dynamic leaf target validation cannot read active rules for T4 templates.");
        return;
    }

    var rules = new ConversionRulesDocument
    {
        SchemaVersion = activeRules.SchemaVersion,
        RulesVersion = "configvalidation-dynamic-leaf",
        Name = "Dynamic leaf fixture",
        Source = new SourceRules
        {
            HostCreateEvents = ["create"],
            Fields = new Dictionary<string, SourceFieldRule>(StringComparer.OrdinalIgnoreCase)
            {
                ["code"] = new() { Source = "code" },
                ["className"] = new() { Source = "className" },
                ["ipAddress"] = new() { Source = "ip_address" },
                ["dynamicHostGroups"] = new() { Source = "DynamicHostGroups" },
                ["dynamicTags"] = new() { Source = "DynamicTags" }
            }
        },
        Zabbix = new ZabbixRules
        {
            Method = "host.create"
        },
        Defaults = new ConversionDefaults
        {
            Host = new HostDefaults
            {
                Status = 0,
                InventoryMode = -1
            },
            AgentInterface = new InterfaceSettings
            {
                Type = 1,
                Main = 1,
                UseIp = 1,
                Port = "10050"
            }
        },
        EventRoutingRules =
        [
            new EventRoutingRule
            {
                EventType = "create",
                Method = "host.create",
                TemplateName = "hostCreateJsonRpcRequestLines",
                RequiredFields = ["entityId", "className", "interfaceAddress"],
                Publish = true
            }
        ],
        HostProfiles =
        [
            new HostProfileRule
            {
                Name = "dynamic-main",
                Priority = 10,
                When = new RuleCondition { Expression = new ConditionExpression { Operator = "always" } },
                HostNameTemplate = "cmdb-dynamic-<#= Model.Code ?? Model.EntityId #>",
                VisibleNameTemplate = "Dynamic <#= Model.Code ?? Model.EntityId #>",
                InterfaceProfileRef = "agent",
                Mode = "ip",
                ValueField = "ipAddress"
            }
        ],
        GroupSelectionRules =
        [
            new SelectionRule
            {
                Name = "dynamic-groups-from-leaf",
                Priority = 10,
                TargetMode = "dynamicFromLeaf",
                ValueField = "dynamicHostGroups",
                CreateIfMissing = true,
                When = ProfileCondition("dynamic-main", new ConditionExpression { Operator = "exists", Field = "dynamicHostGroups" })
            }
        ],
        TemplateSelectionRules =
        [
            new SelectionRule
            {
                Name = "default-template",
                Priority = 10,
                Templates =
                [
                    new LookupItem { Name = "ICMP Ping", TemplateId = "10564" }
                ],
                When = ProfileCondition("dynamic-main", new ConditionExpression { Operator = "always" })
            }
        ],
        TagSelectionRules =
        [
            new SelectionRule
            {
                Name = "dynamic-tags-from-leaf",
                Priority = 10,
                TargetMode = "dynamicFromLeaf",
                ValueField = "dynamicTags",
                Tags =
                [
                    new TagDefinition
                    {
                        Tag = "cmdb.dynamic"
                    }
                ],
                When = ProfileCondition("dynamic-main", new ConditionExpression { Operator = "exists", Field = "dynamicTags" })
            }
        ],
        T4Templates = activeRules.T4Templates
    };

    var message = JsonSerializer.Serialize(new
    {
        source = "cmdbuild",
        eventType = "create",
        entityType = "DynamicLeafCI",
        entityId = "3001",
        payload = new Dictionary<string, object?>
        {
            ["source"] = "cmdbuild",
            ["eventType"] = "create",
            ["className"] = "DynamicLeafCI",
            ["id"] = "3001",
            ["code"] = "DYNAMIC-LEAF-001",
            ["ip_address"] = "192.168.210.10",
            ["DynamicHostGroups"] = "CMDB/Dynamic/TeamA; CMDB/Dynamic/TeamB",
            ["DynamicTags"] = "critical; owned-by-platform"
        }
    });

    var reader = new CmdbEventReader();
    var source = reader.Read(message, rules);
    var renderer = new T4TemplateRenderer(Options.Create(new ConversionRulesOptions
    {
        AddDefaultDirectives = true
    }));
    var converter = new CmdbToZabbixConverter(
        renderer,
        Options.Create(new ConversionRulesOptions
        {
            AddDefaultDirectives = true
        }));
    var results = await converter.ConvertAsync(source, rules, CancellationToken.None);
    var result = results.FirstOrDefault(item => item.ShouldPublish);
    if (result?.Value is null)
    {
        errors.Add("Dynamic leaf target validation expected a host.create request.");
        return;
    }

    using var beforeResolveDocument = JsonDocument.Parse(result.Value);
    var beforeResolveParams = beforeResolveDocument.RootElement.GetProperty("params");
    var beforeResolveGroups = beforeResolveParams.GetProperty("groups");
    foreach (var groupName in new[] { "CMDB/Dynamic/TeamA", "CMDB/Dynamic/TeamB" })
    {
        if (!beforeResolveGroups.EnumerateArray().Any(item =>
            string.Equals(ReadElementString(item, "name"), groupName, StringComparison.Ordinal)
            && ReadElementBool(item, "createIfMissing")))
        {
            errors.Add($"Dynamic leaf target validation expected converter to render dynamic host group '{groupName}' with createIfMissing=true.");
        }
    }

    var beforeResolveTags = beforeResolveParams.GetProperty("tags");
    foreach (var tagValue in new[] { "critical", "owned-by-platform" })
    {
        if (!beforeResolveTags.EnumerateArray().Any(item =>
            string.Equals(ReadElementString(item, "tag"), "cmdb.dynamic", StringComparison.Ordinal)
            && string.Equals(ReadElementString(item, "value"), tagValue, StringComparison.Ordinal)))
        {
            errors.Add($"Dynamic leaf target validation expected dynamic tag cmdb.dynamic={tagValue}.");
        }
    }

    var zabbixReader = new ZabbixRequestReader();
    var zabbixRequest = zabbixReader.Read("3001", result.Value);
    var zabbixClient = new FakeDynamicHostGroupZabbixClient(new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
    {
        ["CMDB/Dynamic/TeamA"] = "91001",
        ["CMDB/Dynamic/TeamB"] = "91002"
    });
    var resolver = new ZabbixDynamicHostGroupResolver(
        zabbixClient,
        Options.Create(new ZabbixOptions
        {
            AllowDynamicHostGroupCreate = true
        }),
        zabbixReader);

    var resolvedRequest = await resolver.ResolveAsync(zabbixRequest, CancellationToken.None);
    using var resolvedDocument = JsonDocument.Parse(resolvedRequest.ZabbixJson);
    var resolvedParams = resolvedDocument.RootElement.GetProperty("params");
    var resolvedGroups = resolvedParams.GetProperty("groups");
    foreach (var groupId in new[] { "91001", "91002" })
    {
        if (!resolvedGroups.EnumerateArray().Any(item =>
            string.Equals(ReadElementString(item, "groupid"), groupId, StringComparison.Ordinal)))
        {
            errors.Add($"Dynamic leaf target validation expected resolved Zabbix request to attach created host group id {groupId}.");
        }
    }

    if (resolvedGroups.EnumerateArray().Any(item => !string.IsNullOrWhiteSpace(ReadElementString(item, "name"))))
    {
        errors.Add("Dynamic leaf target validation expected final Zabbix host payload to contain groupid objects, not unresolved group names.");
    }

    if (!zabbixClient.CreatedNames.SetEquals(new[] { "CMDB/Dynamic/TeamA", "CMDB/Dynamic/TeamB" }))
    {
        errors.Add("Dynamic leaf target validation expected first-seen host groups to be created before host.create/update.");
    }

    var resolvedTags = resolvedParams.GetProperty("tags");
    foreach (var tagValue in new[] { "critical", "owned-by-platform" })
    {
        if (!resolvedTags.EnumerateArray().Any(item =>
            string.Equals(ReadElementString(item, "tag"), "cmdb.dynamic", StringComparison.Ordinal)
            && string.Equals(ReadElementString(item, "value"), tagValue, StringComparison.Ordinal)))
        {
            errors.Add($"Dynamic leaf target validation expected dynamic tag cmdb.dynamic={tagValue} to stay attached to the same host payload.");
        }
    }
}

static void ValidateHostProfilesForEntityClasses(JsonObject rules, List<string> errors)
{
    var hostProfiles = GetArray(rules, "hostProfiles").OfType<JsonObject>().ToArray();
    foreach (var className in GetArray(rules, "source:entityClasses")
        .Select(item => item?.GetValue<string>())
        .Where(item => !string.IsNullOrWhiteSpace(item)))
    {
        if (!hostProfiles.Any(profile => HostProfileCanMatchClass(profile, className!)))
        {
            errors.Add($"Rules file source entity class '{className}' has no matching hostProfiles entry.");
        }
    }
}

static bool HostProfileCanMatchClass(JsonObject profile, string className)
{
    if (GetBool(profile, "enabled") == false)
    {
        return false;
    }

    return ConditionCanMatchClass(profile["when"]?["expression"], className);
}

static RuleCondition ProfileCondition(string profileName, ConditionExpression condition)
{
    return new RuleCondition
    {
        Expression = new ConditionExpression
        {
            Operator = "all",
            Items =
            [
                new ConditionExpression { Operator = "equals", Field = "hostProfile", Value = profileName },
                condition
            ]
        }
    };
}

static void ValidateRulesConditionSchema(string rulesPath, List<string> errors)
{
    try
    {
        var json = File.ReadAllText(rulesPath);
        var rules = JsonSerializer.Deserialize<ConversionRulesDocument>(json, new JsonSerializerOptions(JsonSerializerDefaults.Web)
        {
            PropertyNameCaseInsensitive = true
        });
        if (rules is null)
        {
            errors.Add("Rules condition validation cannot deserialize rules document.");
            return;
        }

        errors.AddRange(ConversionRulesSchemaValidator.Validate(json, rules));
        foreach (var ignored in ProfileScopedRulePolicy.FindIgnoredRules(rules))
        {
            var profile = string.IsNullOrWhiteSpace(ignored.ProfileName)
                ? string.Empty
                : $" '{ignored.ProfileName}'";
            errors.Add($"{ignored.Collection}[{ignored.Index}] must declare one known hostProfile with root all/equals scope: {ignored.Reason}{profile}.");
        }
    }
    catch (Exception ex)
    {
        errors.Add($"Rules condition validation cannot read rules document: {ex.Message}");
    }
}

static void ValidateProfileScopedRuleContract(List<string> errors)
{
    const string validJson = """
        {
          "source": {
            "fields": {
              "criticality": { "cmdbPath": "ARM.Criticality" }
            }
          },
          "hostProfiles": [{
            "name": "arm-main",
            "when": { "expression": { "operator": "regex", "field": "className", "pattern": "(?i)^ARM$" } }
          }],
          "eventRoutingRules": [{ "eventType": "create", "publish": true, "method":"host.create", "templateName":"hostCreateJsonRpcRequestLines" }],
          "t4Templates":{"hostCreateJsonRpcRequestLines":["standard"]},
          "templateSelectionRules": [{
            "when": { "expression": { "operator": "all", "items": [
              { "operator": "equals", "field": "hostProfile", "value": "arm-main" },
              { "operator": "exists", "field": "criticality" }
            ] } }
          }]
        }
        """;
    const string invalidJson = """
        {
          "source": {
            "fields": {
              "criticality": { "cmdbPath": "ARM.Criticality" },
              "printerModel": { "cmdbPath": "Printer.Model" }
            }
          },
          "hostProfiles": [{
            "name": "arm-main",
            "when": { "expression": { "operator": "equals", "field": "className", "value": "ARM" } }
          }],
          "eventRoutingRules": [{ "eventType": "create", "publish": true, "method":"host.create", "templateName":"hostCreateJsonRpcRequestLines" }],
          "t4Templates":{"hostCreateJsonRpcRequestLines":["standard"]},
          "templateSelectionRules": [{
            "when": { "expression": { "operator": "all", "items": [
              { "operator": "equals", "field": "hostProfile", "value": "arm-main" },
              { "operator": "equals", "field": "className", "value": "ARM" },
              { "operator": "exists", "field": "printerModel" }
            ] } }
          }]
        }
        """;
    const string legacyJson = """
        {
          "hostProfiles": [{
            "name": "arm-main",
            "enabled": false,
            "when": { "expression": { "operator": "equals", "field": "className", "value": "ARM" } }
          }],
          "templateSelectionRules": [{
            "when": { "expression": { "operator": "always" } }
          }]
        }
        """;
    var options = new JsonSerializerOptions(JsonSerializerDefaults.Web)
    {
        PropertyNameCaseInsensitive = true
    };
    var validRules = JsonSerializer.Deserialize<ConversionRulesDocument>(validJson, options);
    var invalidRules = JsonSerializer.Deserialize<ConversionRulesDocument>(invalidJson, options);
    var legacyRules = JsonSerializer.Deserialize<ConversionRulesDocument>(legacyJson, options);
    if (validRules is null || invalidRules is null || legacyRules is null)
    {
        errors.Add("Profile-scoped rule contract test cannot deserialize fixture.");
        return;
    }

    var validErrors = ConversionRulesSchemaValidator.Validate(validJson, validRules);
    if (validErrors.Count > 0)
    {
        errors.Add($"Profile-scoped rule contract rejected valid rule: {string.Join("; ", validErrors)}");
    }

    var invalidErrors = ConversionRulesSchemaValidator.Validate(invalidJson, invalidRules);
    if (!invalidErrors.Any(error => error.Contains("cannot use 'className'", StringComparison.Ordinal))
        || !invalidErrors.Any(error => error.Contains("field 'printerModel' belongs to CMDBuild class 'Printer'", StringComparison.Ordinal)))
    {
        errors.Add("Profile-scoped rule contract did not reject className or a foreign CMDBuild field.");
    }

    var legacyErrors = ConversionRulesSchemaValidator.Validate(legacyJson, legacyRules);
    if (legacyErrors.Count > 0)
    {
        errors.Add($"Legacy unscoped rule must remain loadable for diagnostics: {string.Join("; ", legacyErrors)}");
    }
    if (ProfileScopedRulePolicy.FindIgnoredRules(legacyRules) is not [{ Collection: "templateSelectionRules", Index: 0, Reason: "host_profile_required" }])
    {
        errors.Add("Legacy unscoped rule was not marked as ignored.");
    }
    if (ProfileScopedRulePolicy.FindReachabilityIssues(legacyRules) is not [{ Collection: "templateSelectionRules", Index: 0, Reason: "host_profile_required" }])
    {
        errors.Add("Reachability status must report an unscoped rule without exposing its contents.");
    }
    var disabledRules = JsonSerializer.Deserialize<ConversionRulesDocument>(validJson.Replace("\"name\": \"arm-main\"", "\"name\": \"arm-main\", \"enabled\": false", StringComparison.Ordinal), new JsonSerializerOptions(JsonSerializerDefaults.Web));
    if (disabledRules is null || !disabledRules.HostProfiles.Any(profile => !profile.Enabled) || !ProfileScopedRulePolicy.FindReachabilityIssues(disabledRules).Any(issue => issue.Reason == "host_profile_disabled"))
        errors.Add("Reachability status must report a disabled host profile.");
}

static void ValidateEventRoutingRuleContract(List<string> errors)
{
    const string duplicateRoutesJson = """
        {
          "eventRoutingRules": [
            { "eventType": "update", "publish": false },
            { "eventType": "UPDATE", "publish": true }
          ]
        }
        """;
    const string missingUpdateJson = """
        {
          "hostProfiles": [{
            "name": "arm-main",
            "createOnUpdateWhenMissing": true,
            "when": { "expression": { "operator": "equals", "field": "className", "value": "ARM" } }
          }],
          "eventRoutingRules": [{ "eventType": "create", "publish": true, "method":"host.create", "templateName":"hostCreateJsonRpcRequestLines" }],
          "t4Templates":{"hostCreateJsonRpcRequestLines":["standard"]}
        }
        """;
    var options = new JsonSerializerOptions(JsonSerializerDefaults.Web)
    {
        PropertyNameCaseInsensitive = true
    };
    var duplicateRules = JsonSerializer.Deserialize<ConversionRulesDocument>(duplicateRoutesJson, options);
    var missingUpdateRules = JsonSerializer.Deserialize<ConversionRulesDocument>(missingUpdateJson, options);
    if (duplicateRules is null || missingUpdateRules is null)
    {
        errors.Add("Event routing contract test cannot deserialize fixture.");
        return;
    }

    var duplicateErrors = ConversionRulesSchemaValidator.Validate(duplicateRoutesJson, duplicateRules);
    if (!duplicateErrors.Any(error => error.Contains("duplicate eventType 'update'", StringComparison.OrdinalIgnoreCase)))
    {
        errors.Add("Event routing contract accepted duplicate eventType values.");
    }

    var missingUpdateErrors = ConversionRulesSchemaValidator.Validate(missingUpdateJson, missingUpdateRules);
    if (missingUpdateErrors.Any(error => error.Contains("update", StringComparison.OrdinalIgnoreCase)))
    {
        errors.Add("An obsolete profile option must not require an update route.");
    }
    if (!duplicateErrors.Any(error => error.Contains("host.get fallback", StringComparison.Ordinal)))
        errors.Add("An enabled update route without host.get was accepted.");
}

static async Task ValidateKafkaConsumerReadiness(List<string> errors)
{
    var readiness = new KafkaConsumerReadiness();
    if ((await readiness.CheckAsync(CancellationToken.None)).Ready)
    {
        errors.Add("Kafka consumer readiness must remain false before partition assignment.");
    }

    readiness.MarkAssigned([new Confluent.Kafka.TopicPartition("test", 0)]);
    if ((await readiness.CheckAsync(CancellationToken.None)).Ready)
    {
        errors.Add("Kafka consumer readiness requires successful broker metadata probe.");
    }
    readiness.MarkProbeSucceeded();
    if (!(await readiness.CheckAsync(CancellationToken.None)).Ready)
    {
        errors.Add("Kafka consumer readiness must become true after partition assignment.");
    }

    readiness.MarkConsumerError(isFatal: false);
    if ((await readiness.CheckAsync(CancellationToken.None)).Ready is false)
    {
        errors.Add("Kafka consumer readiness must remain true after a transient consume error.");
    }

    readiness.MarkConsumerError(isFatal: false);
    readiness.MarkConsumerError(isFatal: false);
    if ((await readiness.CheckAsync(CancellationToken.None)).Ready)
    {
        errors.Add("Kafka consumer readiness must fail after three consecutive consume errors.");
    }
    readiness.MarkProbeSucceeded();
    if ((await readiness.CheckAsync(CancellationToken.None)).Ready)
    {
        errors.Add("A successful independent probe must not clear consumer errors.");
    }
    readiness.MarkPollSucceeded();
    if (!(await readiness.CheckAsync(CancellationToken.None)).Ready)
    {
        errors.Add("Kafka consumer readiness must recover after a successful poll with assignment.");
    }

    readiness.MarkConsumerError(isFatal: true);
    readiness.MarkPollSucceeded();
    if ((await readiness.CheckAsync(CancellationToken.None)).Ready)
    {
        errors.Add("Kafka consumer readiness must become false after a fatal consume error.");
    }

    readiness.MarkUnavailable();
    if ((await readiness.CheckAsync(CancellationToken.None)).Ready)
    {
        errors.Add("Kafka consumer readiness must become false after consumer unavailability.");
    }
}

static bool ConditionCanMatchClass(JsonNode? expressionNode, string className)
{
    if (expressionNode is not JsonObject expression)
    {
        return false;
    }

    var operation = GetString(expression, "operator")?.ToLowerInvariant();
    if (operation == "always")
    {
        return true;
    }
    if (operation == "all")
    {
        return GetArray(expression, "items").All(item => ConditionCanMatchClass(item, className));
    }
    if (operation == "any")
    {
        return GetArray(expression, "items").Any(item => ConditionCanMatchClass(item, className));
    }
    if (operation == "not")
    {
        return true;
    }
    if (!string.Equals(GetString(expression, "field"), "className", StringComparison.OrdinalIgnoreCase))
    {
        return true;
    }
    if (operation == "equals")
    {
        return string.Equals(NormalizeRuleName(GetString(expression, "value")), NormalizeRuleName(className), StringComparison.OrdinalIgnoreCase);
    }
    if (operation == "notequals")
    {
        return !string.Equals(NormalizeRuleName(GetString(expression, "value")), NormalizeRuleName(className), StringComparison.OrdinalIgnoreCase);
    }
    if (operation == "regex")
    {
        var pattern = GetString(expression, "pattern");
        return !string.IsNullOrWhiteSpace(pattern) && (RegexPatternCanMatchClass(pattern, className)
            || RegexLiteralValues(pattern).Any(value => string.Equals(NormalizeRuleName(value), NormalizeRuleName(className), StringComparison.OrdinalIgnoreCase)));
    }
    if (operation == "notregex")
    {
        var pattern = GetString(expression, "pattern");
        return string.IsNullOrWhiteSpace(pattern) || !RegexPatternCanMatchClass(pattern, className);
    }
    return true;
}

static bool RegexPatternCanMatchClass(string pattern, string className)
{
    try
    {
        return System.Text.RegularExpressions.Regex.IsMatch(
            className,
            pattern,
            System.Text.RegularExpressions.RegexOptions.CultureInvariant);
    }
    catch (ArgumentException)
    {
        return false;
    }
}

static IEnumerable<string> RegexLiteralValues(string pattern)
{
    var cleaned = pattern
        .Replace("(?i)", "", StringComparison.OrdinalIgnoreCase)
        .Replace("\\b", "", StringComparison.Ordinal)
        .Trim('^', '$')
        .Replace("(", "", StringComparison.Ordinal)
        .Replace(")", "", StringComparison.Ordinal);

    return cleaned
        .Split('|', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
        .Select(item => item.Replace("\\", "", StringComparison.Ordinal))
        .Select(item => new string(item.Where(char.IsLetterOrDigit).ToArray()))
        .Where(item => item.Length > 0);
}

static string NormalizeRuleName(string? value)
{
    return new string((value ?? string.Empty).Where(char.IsLetterOrDigit).Select(char.ToLowerInvariant).ToArray());
}

static void ValidateDemoSourceFieldMetadata(JsonObject rules, List<string> errors)
{
    foreach (var (fieldName, expectedAttribute) in new Dictionary<string, string>
    {
        ["ipAddress"] = "PrimaryIp",
        ["dnsName"] = "DnsName",
        ["c2mExtraInterface1Ip"] = "ExtraInterface1Ip",
        ["c2mExtraInterface2Ip"] = "ExtraInterface2Ip",
        ["c2mSeparateProfile1Ip"] = "SeparateProfile1Ip",
        ["c2mSeparateProfile2Ip"] = "SeparateProfile2Ip",
        ["c2mAddressRefIp"] = "AddressRef",
        ["c2mDeepReferenceIp"] = "Reference1",
        ["c2mDeepReferenceLookup"] = "Reference1"
    })
    {
        var actualAttribute = GetString(rules, $"source:fields:{fieldName}:cmdbAttribute");
        if (!string.Equals(actualAttribute, expectedAttribute, StringComparison.Ordinal))
        {
            errors.Add($"Active rules file source field '{fieldName}' must define cmdbAttribute '{expectedAttribute}' for Mapping/CMDBuild Body generation.");
        }
    }
}

static void ValidateArchitectureArtifacts(string repositoryRoot, List<string> errors)
{
    var requiredFiles = new[]
    {
        "aa/README.md",
        "PROJECT_DOCUMENTATION.md",
        "aa/business-process.md",
        "aa/business-process.mmd",
        "aa/information-model.md",
        "aa/information-model.mmd",
        "aa/deployment.md",
        "aa/deployment-test.mmd",
        "aa/configuration-files.md",
        "aa/asyncapi/cmdb2monitoring.asyncapi.yaml",
        "aa/openapi/cmdbwebhooks2kafka.openapi.yaml",
        "aa/openapi/health.openapi.yaml",
        "aa/openapi/monitoring-ui-api.openapi.yaml",
        "aa/schemas/cmdb-webhook-envelope.schema.json",
        "aa/schemas/zabbix-jsonrpc-request.schema.json",
        "aa/schemas/zabbix-processing-response.schema.json",
        "aa/schemas/zabbix-binding-event.schema.json",
        "aa/schemas/dead-letter-message.schema.json",
        "aa/schemas/conversion-rules.schema.json",
        "aa/maps/healthcheck-map.md",
        "aa/maps/kafka-access-map.md",
        "aa/maps/metrics-map.md",
        "aa/maps/secrets-map.md",
        "aa/maps/event-registration-map.md"
    };

    foreach (var relativeFile in requiredFiles)
    {
        var fullPath = Path.Combine(repositoryRoot, relativeFile);
        if (!File.Exists(fullPath))
        {
            errors.Add($"Missing architecture artifact: {relativeFile}");
            continue;
        }

        if (new FileInfo(fullPath).Length == 0)
        {
            errors.Add($"Architecture artifact is empty: {relativeFile}");
        }

        if (relativeFile.EndsWith(".schema.json", StringComparison.OrdinalIgnoreCase))
        {
            ValidateJsonSchemaArtifact(fullPath, relativeFile, errors);
        }
    }
}

static void ValidateJsonSchemaArtifact(string fullPath, string relativeFile, List<string> errors)
{
    var schema = LoadJsonObject(fullPath, errors);
    if (schema is null)
    {
        return;
    }

    RequireNonEmpty(schema, "$schema", relativeFile, errors);
    RequireNonEmpty(schema, "$id", relativeFile, errors);
    RequireNonEmpty(schema, "title", relativeFile, errors);
    RequireNonEmpty(schema, "type", relativeFile, errors);
}

static void ValidateNoEmbeddedSecrets(ServiceDefinition service, JsonObject config, string environment, List<string> errors)
{
    foreach (var path in new[]
    {
        "Kafka:Password",
        "Kafka:Input:Password",
        "Kafka:Output:Password",
        "Kafka:BindingOutput:Password",
        "ElkLogging:Kafka:Password",
        "ElkLogging:Elk:ApiKey",
        "Zabbix:ApiToken",
        "Zabbix:Password",
        "Cmdbuild:Password",
        "CmdbWebhook:BearerToken"
    })
    {
        var value = GetString(config, path);
        if (!string.IsNullOrWhiteSpace(value) && !IsSecretReference(value))
        {
            errors.Add($"{service.Name}:{environment} must not contain a literal secret in {path}; use env/secret storage.");
        }
    }
}

static void ValidateCmdbWebhookAuthorization(
    JsonObject config,
    string environment,
    string context,
    List<string> errors,
    List<string> warnings)
{
    var mode = GetString(config, "CmdbWebhook:AuthorizationMode") ?? "Static";
    if (!IsOneOf(mode, "Static", "Disabled"))
    {
        errors.Add($"{context} CmdbWebhook:AuthorizationMode has unsupported value '{mode}'.");
        return;
    }

    if (!IsOneOf(mode, "Static"))
    {
        return;
    }

    if (!string.IsNullOrWhiteSpace(GetString(config, "CmdbWebhook:BearerToken")))
    {
        return;
    }

    if (environment.Equals("base", StringComparison.OrdinalIgnoreCase)
        || environment.Equals("Development", StringComparison.OrdinalIgnoreCase))
    {
        warnings.Add($"{context} uses Static webhook authorization with an empty CmdbWebhook:BearerToken; provide it through env/secret storage for deployment.");
        return;
    }

    errors.Add($"{context} CmdbWebhook:BearerToken is required when AuthorizationMode is Static.");
}

static bool IsSecretReference(string value)
{
    var trimmed = value.Trim();
    return trimmed.StartsWith("secret://", StringComparison.OrdinalIgnoreCase)
        || trimmed.StartsWith("aapm://", StringComparison.OrdinalIgnoreCase);
}

static void ValidateStringArray(JsonObject config, string path, string context, List<string> errors)
{
    var array = GetArray(config, path);
    if (array.Count == 0 || array.Any(item => string.IsNullOrWhiteSpace(item?.GetValue<string>())))
    {
        errors.Add($"{context} {path} must be a non-empty string array.");
    }
}

static void ValidateTopicSuffix(JsonObject config, string path, string environment, string context, List<string> errors)
{
    var topic = GetString(config, path);
    if (string.IsNullOrWhiteSpace(topic))
    {
        return;
    }

    if (environment == "development" && !topic.EndsWith(".dev", StringComparison.Ordinal))
    {
        errors.Add($"{context} {path} should use .dev suffix: {topic}");
    }

    if (environment == "base" && topic.EndsWith(".dev", StringComparison.Ordinal))
    {
        errors.Add($"{context} {path} must not use .dev suffix in base config: {topic}");
    }
}

static void RequireRoute(JsonObject config, string path, string context, List<string> errors)
{
    var value = GetString(config, path);
    if (string.IsNullOrWhiteSpace(value) || !value.StartsWith("/", StringComparison.Ordinal))
    {
        errors.Add($"{context} {path} must be a non-empty route starting with '/'.");
    }
}

static void RequireNonEmpty(JsonObject config, string path, string context, List<string> errors)
{
    if (string.IsNullOrWhiteSpace(GetString(config, path)))
    {
        errors.Add($"{context} {path} is required.");
    }
}

static void RequireArray(JsonObject config, string path, string context, List<string> errors)
{
    if (GetArray(config, path).Count == 0)
    {
        errors.Add($"{context} {path} must be a non-empty array.");
    }
}

static void RequireArrayNode(JsonObject config, string path, string context, List<string> errors)
{
    if (GetNode(config, path) is not JsonArray)
    {
        errors.Add($"{context} {path} must be an array.");
    }
}

static void RequireObject(JsonObject config, string path, string context, List<string> errors)
{
    if (GetNode(config, path) is not JsonObject)
    {
        errors.Add($"{context} {path} must be an object.");
    }
}

static void RequirePositiveInt(JsonObject config, string path, string context, List<string> errors)
{
    var value = GetInt(config, path);
    if (value is null or <= 0)
    {
        errors.Add($"{context} {path} must be greater than zero.");
    }
}

static void RequireIntRange(JsonObject config, string path, int min, int max, string context, List<string> errors)
{
    var value = GetInt(config, path);
    if (value is null || value < min || value > max)
    {
        errors.Add($"{context} {path} must be from {min} to {max}.");
    }
}

static void RequireNonNegativeInt(JsonObject config, string path, string context, List<string> errors)
{
    var value = GetInt(config, path);
    if (value is null or < 0)
    {
        errors.Add($"{context} {path} must be non-negative.");
    }
}

static void RequireEqual(string? left, string? right, string leftName, string rightName, List<string> errors)
{
    if (!string.Equals(left, right, StringComparison.Ordinal))
    {
        errors.Add($"{leftName} must match {rightName}: '{left}' != '{right}'.");
    }
}

static JsonArray GetArray(JsonObject config, string path)
{
    return GetNode(config, path) as JsonArray ?? [];
}

static string? GetString(JsonNode? node, string path)
{
    var value = GetNode(node, path);
    return value switch
    {
        null => null,
        JsonValue jsonValue when jsonValue.TryGetValue<string>(out var stringValue) => stringValue,
        JsonValue jsonValue when jsonValue.TryGetValue<int>(out var intValue) => intValue.ToString(System.Globalization.CultureInfo.InvariantCulture),
        JsonValue jsonValue when jsonValue.TryGetValue<bool>(out var boolValue) => boolValue.ToString(System.Globalization.CultureInfo.InvariantCulture),
        _ => null
    };
}

static bool? GetBool(JsonObject config, string path)
{
    var value = GetNode(config, path);
    return value is JsonValue jsonValue && jsonValue.TryGetValue<bool>(out var boolValue)
        ? boolValue
        : null;
}

static int? GetInt(JsonObject config, string path)
{
    var value = GetNode(config, path);
    if (value is JsonValue jsonValue && jsonValue.TryGetValue<int>(out var intValue))
    {
        return intValue;
    }

    return null;
}

static double? GetDouble(JsonObject config, string path)
{
    var value = GetNode(config, path);
    if (value is JsonValue jsonValue && jsonValue.TryGetValue<double>(out var doubleValue))
    {
        return doubleValue;
    }

    return null;
}

static JsonNode? GetNode(JsonNode? node, string path)
{
    var current = node;
    foreach (var segment in path.Split(':', StringSplitOptions.RemoveEmptyEntries))
    {
        if (current is not JsonObject currentObject)
        {
            return null;
        }

        currentObject.TryGetPropertyValue(segment, out current);
    }

    return current;
}

static bool IsOneOf(string value, params string[] allowed)
{
    return allowed.Any(item => string.Equals(item, value, StringComparison.OrdinalIgnoreCase));
}

static string Relative(string path)
{
    return Path.GetRelativePath(Directory.GetCurrentDirectory(), path);
}

static string? ReadElementString(JsonElement element, string propertyName)
{
    if (element.ValueKind != JsonValueKind.Object || !element.TryGetProperty(propertyName, out var value))
    {
        return null;
    }

    return value.ValueKind switch
    {
        JsonValueKind.String => value.GetString(),
        JsonValueKind.Number => value.GetRawText(),
        JsonValueKind.True => bool.TrueString,
        JsonValueKind.False => bool.FalseString,
        _ => null
    };
}

static bool ReadElementBool(JsonElement element, string propertyName)
{
    if (element.ValueKind != JsonValueKind.Object || !element.TryGetProperty(propertyName, out var value))
    {
        return false;
    }

    return value.ValueKind switch
    {
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        JsonValueKind.String => bool.TryParse(value.GetString(), out var parsed) && parsed,
        _ => false
    };
}

internal enum ServiceKind
{
    Webhook,
    Converter,
    ZabbixApi,
    BindingWriter
}

internal sealed record ServiceDefinition(string Name, string RelativePath, ServiceKind Kind);

internal sealed class StatusRulesProvider(Exception? exception) : IConversionRulesProvider
{
    public Task<(ConversionRulesDocument Rules, string Sha256)> GetSnapshotAsync(CancellationToken cancellationToken) => throw exception ?? new NotSupportedException();

    public Task<ConversionRulesStatusResult> GetStatusAsync(CancellationToken cancellationToken)
    {
        if (exception is not null)
        {
            throw exception;
        }

        return Task.FromResult(new ConversionRulesStatusResult(
            "rules",
            "0.2",
            "test",
            new string('a', 64),
            "/app/rules/customer.json",
            null,
            "/app",
            string.Empty,
            false,
            false,
            false,
            "Mono.TextTemplating",
            "hostCreateJsonRpcRequestLines",
            string.Empty,
            false,
            null,
            DateTimeOffset.UtcNow));
    }

    public Task<ConversionRulesReloadResult> ReloadAsync(CancellationToken cancellationToken) => throw exception ?? new NotSupportedException();
}

internal sealed class CapturingLogger<T> : ILogger<T>
{
    public List<IReadOnlyDictionary<string, object?>> Entries { get; } = [];
    public List<Exception?> Exceptions { get; } = [];

    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

    public bool IsEnabled(LogLevel logLevel) => true;

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
    {
        Exceptions.Add(exception);
        if (state is IEnumerable<KeyValuePair<string, object?>> values)
        {
            Entries.Add(values.ToDictionary(item => item.Key, item => item.Value));
        }
    }
}

internal sealed class FakeDynamicHostGroupZabbixClient(IReadOnlyDictionary<string, string> createdGroupIds) : IZabbixClient
{
    public HashSet<string> CreatedNames { get; } = new(StringComparer.OrdinalIgnoreCase);

    public Task<ZabbixApiCallResult> ExecuteAsync(
        ZabbixRequestDocument request,
        CancellationToken cancellationToken)
    {
        throw new NotSupportedException("The configvalidation fake client only resolves dynamic host groups.");
    }

    public Task<HashSet<string>> GetExistingHostGroupIdsAsync(
        IReadOnlyCollection<string> groupIds,
        CancellationToken cancellationToken)
    {
        return Task.FromResult(new HashSet<string>(StringComparer.OrdinalIgnoreCase));
    }

    public Task<IReadOnlyDictionary<string, string>> GetHostGroupIdsByNameAsync(
        IReadOnlyCollection<string> groupNames,
        CancellationToken cancellationToken)
    {
        return Task.FromResult<IReadOnlyDictionary<string, string>>(
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase));
    }

    public Task<string> CreateHostGroupAsync(
        string groupName,
        CancellationToken cancellationToken)
    {
        CreatedNames.Add(groupName);
        if (!createdGroupIds.TryGetValue(groupName, out var groupId))
        {
            throw new InvalidOperationException($"Unexpected dynamic host group creation: {groupName}");
        }

        return Task.FromResult(groupId);
    }

    public Task<IReadOnlyDictionary<string, ZabbixTemplateInfo>> GetTemplateInfosAsync(
        IReadOnlyCollection<string> templateIds,
        CancellationToken cancellationToken)
    {
        return Task.FromResult<IReadOnlyDictionary<string, ZabbixTemplateInfo>>(
            new Dictionary<string, ZabbixTemplateInfo>(StringComparer.OrdinalIgnoreCase));
    }
}
