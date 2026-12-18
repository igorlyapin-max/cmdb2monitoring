using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Cmdb2Monitoring.Logging;
using CmdbKafka2Zabbix.Configuration;
using CmdbKafka2Zabbix.Conversion;
using CmdbKafka2Zabbix.Rules;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

var tests = new (string Name, Func<Task> Run)[]
{
    ("update rereads lookup values when ttl disabled", UpdateRereadsLookupValuesWhenTtlDisabled),
    ("failed binding lookup is not an absent ID", FailedBindingLookup),
    ("host naming matches the UI preview fixtures", HostNameCases),
    ("lookup values cache honors ttl", LookupValuesCacheHonorsTtl),
    ("update rereads reference leaf cards", UpdateRereadsReferenceLeafCards),
    ("update skips foreign class-prefixed cmdb paths", UpdateSkipsForeignClassPrefixedCmdbPaths),
    ("update resolves unrooted reference leaf cards", UpdateResolvesUnrootedReferenceLeafCards),
    ("reference leaf payload key resolves before interface validation", UpdateMapsReferenceLeafPayloadKeyIntoProfileInterface),
    ("update rereads domain leaf cards", UpdateRereadsDomainLeafCards),
    ("update maps reread domain leaf into dynamic host groups", UpdateMapsRereadDomainLeafIntoDynamicHostGroups),
    ("safe payload diagnostics do not expose values", SafePayloadDiagnosticsDoNotExposeValues),
    ("safe payload diagnostics identify malformed payloads", SafePayloadDiagnosticsIdentifyMalformedPayloads),
    ("converter applies profile-scoped template group and tag rules", ConverterAppliesProfileScopedSelections),
    ("selection strategies preserve file order, complete rules and profile overrides", ConverterSelectsByStrategy),
    ("selection strategy JSON rejects incorrect casing", StrategyCasing),
    ("selection skips disabled and empty outputs and logs safe decisions", ConverterSkipsEmptyAssignments),
    ("converter ignores legacy selection rule without hostProfile", ConverterSkipsProfileWithoutTemplateRule),
    ("independent lifecycle policies distinguish negative matches, missing data, inactive and foreign profiles", LifecyclePolicies),
    ("converter keeps delete cleanup without template rule", ConverterKeepsDeleteCleanupWithoutTemplateRule)
};

var failures = new List<string>();
foreach (var test in tests)
{
    try
    {
        await test.Run();
        Console.WriteLine($"PASS {test.Name}");
    }
    catch (Exception ex)
    {
        failures.Add($"{test.Name}: {ex.Message}");
        Console.Error.WriteLine($"FAIL {test.Name}: {ex}");
    }
}

if (failures.Count > 0)
{
    Console.Error.WriteLine("CMDB resolver tests failed:");
    foreach (var failure in failures)
    {
        Console.Error.WriteLine($"- {failure}");
    }

    return 1;
}

Console.WriteLine("CMDB resolver tests passed.");
return 0;

static async Task UpdateRereadsLookupValuesWhenTtlDisabled()
{
    var cmdb = new FakeCmdbuild();
    var resolver = CreateResolver(cmdb, lookupCacheTtlSeconds: 0);
    var rules = RulesWithFields(new Dictionary<string, SourceFieldRule>(StringComparer.OrdinalIgnoreCase)
    {
        ["lifecycle"] = new()
        {
            Source = "lifecycle",
            Type = "lookup",
            LookupType = "LifecycleState",
            Resolve = new SourceFieldResolveRule
            {
                Mode = "lookup",
                ValueMode = "code"
            }
        }
    });

    cmdb.Revision = 1;
    var first = await resolver.ResolveAsync(UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server",
        ["lifecycle"] = "1"
    }), rules, CancellationToken.None);
    AssertField(first, "lifecycle", "active");

    cmdb.Revision = 2;
    var second = await resolver.ResolveAsync(UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server",
        ["lifecycle"] = "2"
    }), rules, CancellationToken.None);
    AssertField(second, "lifecycle", "business-hours");
}

static async Task LookupValuesCacheHonorsTtl()
{
    var cmdb = new FakeCmdbuild();
    var resolver = CreateResolver(cmdb, lookupCacheTtlSeconds: 300);
    var rules = RulesWithFields(new Dictionary<string, SourceFieldRule>(StringComparer.OrdinalIgnoreCase)
    {
        ["lifecycle"] = new()
        {
            Source = "lifecycle",
            Type = "lookup",
            LookupType = "LifecycleState",
            Resolve = new SourceFieldResolveRule
            {
                Mode = "lookup",
                ValueMode = "code"
            }
        }
    });

    cmdb.Revision = 1;
    var first = await resolver.ResolveAsync(UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server",
        ["lifecycle"] = "2"
    }), rules, CancellationToken.None);
    AssertField(first, "lifecycle", "standby-old");

    cmdb.Revision = 2;
    var second = await resolver.ResolveAsync(UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server",
        ["lifecycle"] = "2"
    }), rules, CancellationToken.None);
    AssertField(second, "lifecycle", "standby-old");
    AssertEqual(
        1,
        cmdb.RequestPaths.Count(path => path == "/lookup_types/LifecycleState/values"),
        "lookup values request count");
}

static async Task UpdateRereadsReferenceLeafCards()
{
    var cmdb = new FakeCmdbuild();
    var resolver = CreateResolver(cmdb);
    var rules = RulesWithFields(new Dictionary<string, SourceFieldRule>(StringComparer.OrdinalIgnoreCase)
    {
        ["referenceIp"] = new()
        {
            Source = "addressRef",
            CmdbPath = "Server.addressRef.Ip",
            Type = "ipAddress",
            Resolve = new SourceFieldResolveRule
            {
                Mode = "cmdbPath",
                ValueMode = "leaf",
                MaxDepth = 2
            }
        }
    });

    cmdb.Revision = 1;
    var first = await resolver.ResolveAsync(UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server",
        ["referenceIp"] = "address-1"
    }), rules, CancellationToken.None);
    AssertField(first, "referenceIp", "10.20.0.10");

    cmdb.Revision = 2;
    var second = await resolver.ResolveAsync(UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server",
        ["referenceIp"] = "address-1"
    }), rules, CancellationToken.None);
    AssertField(second, "referenceIp", "10.20.0.20");
}

static async Task UpdateSkipsForeignClassPrefixedCmdbPaths()
{
    var cmdb = new FakeCmdbuild();
    var resolver = CreateResolver(cmdb);
    var rules = RulesWithFields(new Dictionary<string, SourceFieldRule>(StringComparer.OrdinalIgnoreCase)
    {
        ["serveriIp"] = new()
        {
            Source = "ipaddress",
            CmdbPath = "serveri.ipaddress.ipAddr",
            Type = "ipAddress",
            Resolve = new SourceFieldResolveRule
            {
                Mode = "cmdbPath",
                ValueMode = "leaf",
                MaxDepth = 2
            }
        },
        ["ntbookHostname"] = new()
        {
            Source = "hostname",
            CmdbPath = "NTbook.hostname",
            Type = "string",
            Resolve = new SourceFieldResolveRule
            {
                Mode = "none"
            }
        }
    });

    var resolved = await resolver.ResolveAsync(new CmdbSourceEvent(
        Source: "cmdbuild",
        EventType: "update",
        EntityType: "NTbook",
        EntityId: "ntbook-1",
        Code: "ntbook-1",
        ClassName: "NTbook",
        IpAddress: null,
        DnsName: null,
        ZabbixHostId: null,
        Description: null,
        OperatingSystem: null,
        ZabbixTag: null,
        SourceFields: new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["serveriIp"] = "192.168.202.1",
            ["ntbookHostname"] = "ntbook-1.gkm.ru"
        },
        ReceivedAt: DateTimeOffset.UtcNow,
        Payload: JsonDocument.Parse("{}").RootElement.Clone()), rules, CancellationToken.None);

    AssertFieldMissing(resolved, "serveriIp");
    AssertField(resolved, "ntbookHostname", "ntbook-1.gkm.ru");
    AssertNoRequests(cmdb);
}

static async Task UpdateResolvesUnrootedReferenceLeafCards()
{
    var cmdb = new FakeCmdbuild();
    var resolver = CreateResolver(cmdb);
    var rules = RulesWithFields(new Dictionary<string, SourceFieldRule>(StringComparer.OrdinalIgnoreCase)
    {
        ["referenceIp"] = new()
        {
            Source = "addressRef",
            CmdbPath = "addressRef.Ip",
            Type = "ipAddress",
            Resolve = new SourceFieldResolveRule
            {
                Mode = "cmdbPath",
                ValueMode = "leaf",
                MaxDepth = 2
            }
        }
    });

    var resolved = await resolver.ResolveAsync(UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server",
        ["referenceIp"] = "address-1"
    }), rules, CancellationToken.None);

    AssertField(resolved, "referenceIp", "10.20.0.10");
}

static async Task UpdateMapsReferenceLeafPayloadKeyIntoProfileInterface()
{
    var cmdb = new FakeCmdbuild();
    var resolver = CreateResolver(cmdb);
    var converter = CreateConverter();
    var rules = new ConversionRulesDocument
    {
        SchemaVersion = "test",
        RulesVersion = "test",
        Name = "cmdb-resolver-reference-ip-tests",
        Source = new SourceRules
        {
            Fields = new Dictionary<string, SourceFieldRule>(StringComparer.OrdinalIgnoreCase)
            {
                ["entityId"] = new() { Source = "id", Required = true },
                ["className"] = new() { Source = "className", Required = true },
                ["code"] = new() { Source = "code" },
                ["ipAddress"] = new()
                {
                    Source = "ip_address",
                    ValidationRegex = "^(?:(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})\\.){3}(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})$"
                },
                ["referenceIp"] = new()
                {
                    Source = "ipaddress",
                    CmdbPath = "Server.addressRef.Ip",
                    Type = "ipAddress",
                    Resolve = new SourceFieldResolveRule
                    {
                        Mode = "cmdbPath",
                        ValueMode = "leaf",
                        MaxDepth = 2
                    }
                }
            }
        },
        Zabbix = new ZabbixRules
        {
            Method = "host.update"
        },
        EventRoutingRules =
        [
            new EventRoutingRule
            {
                EventType = "update",
                Method = "host.update",
                TemplateName = "hostUpdateJsonRpcRequestLines",
                RequiredFields = ["entityId", "className", "interfaceAddress"],
                Publish = true
            }
        ],
        HostProfiles =
        [
            new HostProfileRule
            {
                Name = "server-main",
                Priority = 10,
                Enabled = true,
                When = new RuleCondition
                {
                    Expression = new ConditionExpression { Operator = "equals", Field = "className", Value = "Server" }
                },
                HostNameTemplate = "cmdb-<#= Model.ClassName #>-<#= Model.Code ?? Model.EntityId #>",
                VisibleNameTemplate = "<#= Model.ClassName #> <#= Model.Code ?? Model.EntityId #>",
                Interfaces =
                [
                    new HostProfileInterfaceRule
                    {
                        Name = "server-main-agent-ip",
                        Priority = 10,
                        Mode = "ip",
                        ValueField = "referenceIp",
                        When = new RuleCondition { Expression = new ConditionExpression { Operator = "exists", Field = "referenceIp" } }
                    }
                ]
            }
        ],
        TemplateSelectionRules =
        [
            new SelectionRule
            {
                Name = "server-template",
                Priority = 10,
                When = ProfileCondition("server-main", new ConditionExpression { Operator = "always" }),
                Templates = [new LookupItem { Name = "ICMP Ping", TemplateId = "10564" }]
            }
        ],
        T4Templates = new T4TemplateSet
        {
            HostUpdateJsonRpcRequestLines =
            [
                "{",
                "  \"jsonrpc\": \"2.0\",",
                "  \"method\": \"<#= Model.CurrentMethod #>\",",
                "  \"params\": {",
                "    \"interfaces\": [",
                "<# for (var i = 0; i < Model.Interfaces.Count; i++) { var item = Model.Interfaces[i]; #>",
                "      { \"ip\": \"<#= item.Ip #>\", \"dns\": \"<#= item.Dns #>\" }<#= i == Model.Interfaces.Count - 1 ? \"\" : \",\" #>",
                "<# } #>",
                "    ]",
                "  },",
                "  \"id\": <#= Model.RequestId #>",
                "}"
            ]
        }
    };

    var source = new CmdbEventReader().Read(JsonSerializer.Serialize(new
    {
        payload = new Dictionary<string, string>
        {
            ["id"] = "server-1",
            ["eventType"] = "update",
            ["className"] = "Server",
            ["code"] = "server-1",
            ["ip_address"] = "address-1"
        }
    }), rules);

    if (source.SourceFields.ContainsKey("referenceIp"))
    {
        throw new InvalidOperationException("referenceIp must not require an ip_address alias in source field rules.");
    }

    var resolved = await resolver.ResolveAsync(source, rules, CancellationToken.None);
    AssertField(resolved, "referenceIp", "10.20.0.10");

    var converted = await converter.ConvertAsync(resolved with { ZabbixHostId = "101" }, rules, CancellationToken.None);
    AssertInterfaceIp(converted, "10.20.0.10");
    AssertMainProfileMetadata(converted, expected: true);
}

static async Task UpdateRereadsDomainLeafCards()
{
    var cmdb = new FakeCmdbuild();
    var resolver = CreateResolver(cmdb);
    var rules = RulesWithFields(new Dictionary<string, SourceFieldRule>(StringComparer.OrdinalIgnoreCase)
    {
        ["domainServiceName"] = new()
        {
            Source = "id",
            CmdbPath = "Server.{domain:Service}.Name",
            Type = "string",
            Resolve = new SourceFieldResolveRule
            {
                Mode = "cmdbPath",
                ValueMode = "leaf",
                CollectionMode = "join",
                CollectionSeparator = "; ",
                MaxDepth = 2
            }
        }
    });

    cmdb.Revision = 1;
    var first = await resolver.ResolveAsync(UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server"
    }), rules, CancellationToken.None);
    AssertField(first, "domainServiceName", "Payments old");

    cmdb.Revision = 2;
    var second = await resolver.ResolveAsync(UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server"
    }), rules, CancellationToken.None);
    AssertField(second, "domainServiceName", "Payments new");
    foreach (var revision in new[] { 3, 4, 5, 6 })
    {
        cmdb.Revision = revision;
        var result = await resolver.ResolveAsync(UpdateEvent(new() { ["id"]="server-1", ["className"]="Server" }), rules, default);
        var empty = revision == 6;
        if (result.EmptyFields.Contains("domainServiceName") != empty || result.UnavailableFields.Contains("domainServiceName") == empty)
            throw new Exception($"Domain read {revision} did not distinguish errors from explicit null.");
    }
}

static async Task UpdateMapsRereadDomainLeafIntoDynamicHostGroups()
{
    var cmdb = new FakeCmdbuild();
    var resolver = CreateResolver(cmdb);
    var converter = CreateConverter();
    var rules = new ConversionRulesDocument
    {
        SchemaVersion = "test",
        RulesVersion = "test",
        Name = "cmdb-resolver-update-tests",
        Source = new SourceRules
        {
            Fields = new Dictionary<string, SourceFieldRule>(StringComparer.OrdinalIgnoreCase)
            {
                ["domainServiceName"] = new()
                {
                    Source = "id",
                    CmdbPath = "Server.{domain:Service}.Name",
                    Type = "string",
                    Resolve = new SourceFieldResolveRule
                    {
                        Mode = "cmdbPath",
                        ValueMode = "leaf",
                        CollectionMode = "join",
                        CollectionSeparator = "; ",
                        MaxDepth = 2
                    }
                }
            }
        },
        Zabbix = new ZabbixRules
        {
            Method = "host.update"
        },
        EventRoutingRules =
        [
            new EventRoutingRule
            {
                EventType = "update",
                Method = "host.update",
                TemplateName = "hostUpdateJsonRpcRequestLines",
                Publish = true
            }
        ],
        HostProfiles =
        [
            new HostProfileRule
            {
                Name = "main",
                Priority = 10,
                Enabled = true,
                When = new RuleCondition { Expression = new ConditionExpression { Operator = "always" } },
                HostNameTemplate = "cmdb-<#= Model.ClassName #>-<#= Model.Code ?? Model.EntityId #>",
                VisibleNameTemplate = "<#= Model.ClassName #> <#= Model.Code ?? Model.EntityId #>"
            }
        ],
        GroupSelectionRules =
        [
            new SelectionRule
            {
                Name = "dynamic-domain-service-group",
                Priority = 10,
                TargetMode = "dynamicFromLeaf",
                ValueField = "domainServiceName",
                CreateIfMissing = true,
                When = ProfileCondition("main", new ConditionExpression { Operator = "exists", Field = "domainServiceName" }),
                HostGroups =
                [
                    new LookupItem
                    {
                        NameTemplate = "<#= Model.Field(\"domainServiceName\") #>",
                        CreateIfMissing = true
                    }
                ]
            }
        ],
        TemplateSelectionRules =
        [
            new SelectionRule
            {
                Name = "server-template",
                Priority = 10,
                When = ProfileCondition("main", new ConditionExpression { Operator = "always" }),
                Templates = [new LookupItem { Name = "ICMP Ping", TemplateId = "10564" }]
            }
        ],
        T4Templates = new T4TemplateSet
        {
            HostUpdateJsonRpcRequestLines =
            [
                "{",
                "  \"jsonrpc\": \"2.0\",",
                "  \"method\": \"<#= Model.CurrentMethod #>\",",
                "  \"params\": {",
                "    \"host\": \"<#= Model.Host #>\",",
                "    \"groups\": [",
                "<# for (var i = 0; i < Model.Groups.Count; i++) { var group = Model.Groups[i]; #>",
                "      { \"name\": \"<#= group.Name #>\", \"createIfMissing\": <#= group.CreateIfMissing ? \"true\" : \"false\" #> }<#= i == Model.Groups.Count - 1 ? \"\" : \",\" #>",
                "<# } #>",
                "    ]",
                "  },",
                "  \"id\": <#= Model.RequestId #>",
                "}"
            ]
        }
    };

    cmdb.Revision = 1;
    var firstSource = await resolver.ResolveAsync(UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server",
        ["code"] = "server-1"
    }), rules, CancellationToken.None);
    var first = await converter.ConvertAsync(firstSource with { ZabbixHostId = "101" }, rules, CancellationToken.None);
    AssertDynamicGroup(first, "Payments old");

    cmdb.Revision = 2;
    var secondSource = await resolver.ResolveAsync(UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server",
        ["code"] = "server-1"
    }), rules, CancellationToken.None);
    var second = await converter.ConvertAsync(secondSource with { ZabbixHostId = "101" }, rules, CancellationToken.None);
    AssertDynamicGroup(second, "Payments new");
}

static Task SafePayloadDiagnosticsDoNotExposeValues()
{
    const string payload = "{\"password\":\"never-log-me\",\"entityId\":\"asset-42\"}";
    var summary = SafePayloadDiagnostics.DescribeJson(payload);

    if (summary.ByteCount != Encoding.UTF8.GetByteCount(payload)
        || summary.FieldNames != "entityId,password"
        || summary.Sha256.Length != 64
        || summary.FieldNames.Contains("never-log-me", StringComparison.Ordinal)
        || summary.Sha256.Contains("never-log-me", StringComparison.Ordinal))
    {
        throw new InvalidOperationException("Safe payload diagnostics exposed an input value or returned invalid metadata.");
    }

    return Task.CompletedTask;
}

static Task SafePayloadDiagnosticsIdentifyMalformedPayloads()
{
    const string payload = "{invalid";
    var summary = SafePayloadDiagnostics.DescribeJson(payload);

    if (summary.ByteCount != Encoding.UTF8.GetByteCount(payload)
        || summary.FieldNames.Length != 0
        || summary.Sha256.Length != 64)
    {
        throw new InvalidOperationException("Malformed payload diagnostics must retain only safe metadata.");
    }

    return Task.CompletedTask;
}

static ConversionRulesDocument ProfileSelectionFixture(params SelectionRule[] templates)
{
    return new ConversionRulesDocument
    {
        SchemaVersion = "test",
        RulesVersion = "test",
        Name = "profile-scoped-selections",
        EventRoutingRules =
        [
            new EventRoutingRule
            {
                EventType = "create",
                Method = "host.create",
                TemplateName = "hostCreateJsonRpcRequestLines",
                Publish = true
            }
        ],
        HostProfiles =
        [
            new HostProfileRule
            {
                Name = "main",
                When = new RuleCondition { Expression = new ConditionExpression { Operator = "always" } },
                HostNameTemplate = "cmdb-<#= Model.EntityId #>",
                VisibleNameTemplate = "CMDB <#= Model.EntityId #>"
            }
        ],
        GroupSelectionRules =
        [
            new SelectionRule
            {
                Name = "profile-group",
                When = ProfileCondition("main", new ConditionExpression { Operator = "always" }),
                HostGroups = [new LookupItem { Name = "Test Group", GroupId = "42" }]
            }
        ],
        TemplateSelectionRules = templates.Length > 0 ? templates :
        [
            new SelectionRule
            {
                Name = "profile-template",
                When = ProfileCondition("main", new ConditionExpression { Operator = "always" }),
                Templates = [new LookupItem { Name = "ICMP Ping", TemplateId = "10564" }]
            }
        ],
        TagSelectionRules =
        [
            new SelectionRule
            {
                Name = "profile-tag",
                When = ProfileCondition("main", new ConditionExpression { Operator = "always" }),
                Tags = [new TagDefinition { Tag = "cmdb.profile", Value = "main" }]
            }
        ],
        T4Templates = new T4TemplateSet
        {
            HostCreateJsonRpcRequestLines =
            [
                "{",
                "  \"jsonrpc\": \"2.0\",",
                "  \"method\": \"<#= Model.CurrentMethod #>\",",
                "  \"params\": {",
                "    \"host\": \"<#= Model.Host #>\",",
                "    \"groups\": [<# for (var i = 0; i < Model.Groups.Count; i++) { #>{ \"groupid\": \"<#= Model.Groups[i].GroupId #>\" }<#= i + 1 < Model.Groups.Count ? \",\" : \"\" #><# } #>],",
                "    \"templates\": [<# for (var i = 0; i < Model.Templates.Count; i++) { #>{ \"templateid\": \"<#= Model.Templates[i].TemplateId #>\" }<#= i + 1 < Model.Templates.Count ? \",\" : \"\" #><# } #>],",
                "    \"tags\": [<# for (var i = 0; i < Model.Tags.Count; i++) { #>{ \"tag\": \"<#= Model.Tags[i].Tag #>\", \"value\": \"<#= Model.Tags[i].Value #>\" }<#= i + 1 < Model.Tags.Count ? \",\" : \"\" #><# } #>]",
                "  },",
                "  \"id\": <#= Model.RequestId #>",
                "}"
            ]
        }
    };
}

static async Task ConverterSelectsByStrategy()
{
    static SelectionRule Template(int priority, string name, params string[] ids) => new()
    {
        Name = name,
        Priority = priority,
        When = ProfileCondition("main", new ConditionExpression { Operator = "always" }),
        Templates = ids.Select(id => new LookupItem { TemplateId = id, Name = id }).ToArray()
    };

    var rules = ProfileSelectionFixture(
        Template(20, "last", "4"),
        new SelectionRule
        {
            Priority = 1,
            When = ProfileCondition("main", new ConditionExpression { Operator = "equals", Field = "code", Value = "other" }),
            Templates = [new LookupItem { TemplateId = "5" }]
        },
        Template(10, "z-first-in-file", "1", "2"),
        Template(10, "a-second-in-file", "3"));
    var converter = CreateConverter();
    var source = UpdateEvent(new() { ["id"] = "server-1", ["className"] = "Server" }) with { EventType = "create" };
    async Task Check(params string[] expected)
    {
        var result = (await converter.ConvertAsync(source, rules, CancellationToken.None)).Single();
        using var payload = JsonDocument.Parse(result.Value!);
        var fields = payload.RootElement.GetProperty("params");
        var ids = fields.GetProperty("templates").EnumerateArray().Select(t => t.GetProperty("templateid").GetString());
        if (!ids.SequenceEqual(expected) || fields.GetProperty("groups")[0].GetProperty("groupid").GetString() != "42"
            || fields.GetProperty("tags")[0].GetProperty("value").GetString() != "main")
            throw new InvalidOperationException($"Unexpected selection for {string.Join(",", expected)}: {fields}");
    }
    await Check("1", "2", "3", "4");
    rules.SelectionStrategies["templates"] = "firstMatch";
    await Check("1", "2");
    var overrides = rules.HostProfiles[0].SelectionStrategies;
    overrides["templates"] = "allMatches";
    await Check("1", "2", "3", "4");
    rules.SelectionStrategies.Clear();
    overrides["templates"] = "firstMatch";
    await Check("1", "2");
    overrides.Clear();
    await Check("1", "2", "3", "4");
}

static Task StrategyCasing()
{
    foreach (var json in new[]
    {
        """{"SelectionStrategies":{"templates":"firstMatch"}}""",
        """{"hostProfiles":[{"enabled":false,"selectionstrategies":{"tags":"allMatches"}}]}""",
        """{"selectionStrategies":{},"SELECTIONSTRATEGIES":{}}"""
    })
    {
        var document = JsonSerializer.Deserialize<ConversionRulesDocument>(json, JsonSerializerOptions.Web)!;
        var errors = ConversionRulesSchemaValidator.Validate(json, document);
        if (!errors.Any(error => error.Contains("must be spelled selectionStrategies", StringComparison.Ordinal)))
            throw new InvalidOperationException("Incorrect strategy property casing accepted.");
    }
    return Task.CompletedTask;
}

static async Task ConverterSkipsEmptyAssignments()
{
    var input = JsonNode.Parse("""
        {
          "selectionStrategies":{"templates":"firstMatch","hostGroups":"firstMatch","inventoryFields":"firstMatch"},
          "defaults":{"host":{"status":0},"snmpInterface":{"type":2,"useip":1,"port":"161"}},
          "eventRoutingRules":[{"eventType":"create","method":"host.create","templateName":"hostCreateJsonRpcRequestLines"}],
          "hostProfiles":[{"name":"main","when":{"expression":{"operator":"equals","field":"className","value":"Server"}},
            "selectionStrategies":{"tags":"firstMatch"}}],
          "templateSelectionRules":[
            {"enabled":false,"templates":[{"templateid":"9"}]},
            {"name":"never-log-me","templates":[{"name":"never-log-me"}]},
            {"templates":[{"templateid":"1"},{"templateid":"2"}]},
            {"templates":[{"templateid":"3"}]}],
          "groupSelectionRules":[{"targetMode":"dynamicFromLeaf","valueField":"missing"},{"hostGroups":[{"groupid":"42"}]}],
          "hostStatusSelectionRules":[{"hostStatusRef":"defaults.hostStatus"},{"hostStatus":{"status":1}}],
          "proxySelectionRules":[{"proxies":[{}]},{"proxy":{"proxyid":"17"}}],
          "tlsPskSelectionRules":[{"tlsPskRef":"defaults.tlsPsk"},{"tlsPskMode":{"tls_connect":2}}],
          "interfaceProfileSelectionRules":[{"interfaceProfileRef":"absent"}],
          "interfaceSelectionRules":[{},{"interfaceRef":"snmpInterface"},{"interfaceRef":"agentInterface"}],
          "interfaceAddressRules":[
            {"enabled":false,"mode":"ip","valueField":"ipAddress","when":{"expression":{"operator":"always"}}},
            {"mode":"ip","valueField":"missing","when":{"expression":{"operator":"always"}}},
            {"mode":"ip","valueField":"secondary","when":{"expression":{"operator":"always"}}}],
          "tagSelectionRules":[{"targetMode":"dynamicFromLeaf","valueField":"missing"},{"tags":[{"tag":"real"}]},{"tags":[{"tag":"later"}]}],
          "inventorySelectionRules":[{"inventoryFields":[{"field":"os","valueTemplate":"<#= Model.DnsName #>"}]},
            {"inventoryField":{"field":"os","value":"linux"}}],
          "t4Templates":{"hostCreateJsonRpcRequestLines":["{}"]}
        }
        """)!.AsObject();
    foreach (var (_, entries) in input.Where(pair => pair.Key.EndsWith("SelectionRules", StringComparison.Ordinal)))
    {
        foreach (var entry in entries!.AsArray())
            entry!["when"] = JsonSerializer.SerializeToNode(ProfileCondition("main", new ConditionExpression { Operator = "always" }), JsonSerializerOptions.Web);
    }
    var rules = input.Deserialize<ConversionRulesDocument>(JsonSerializerOptions.Web)!;
    var errors = ConversionRulesSchemaValidator.Validate(input.ToJsonString(), rules);
    if (errors.Count != 0) throw new InvalidOperationException(string.Join("; ", errors));
    var source = UpdateEvent(new() { ["id"] = "never-log-me", ["className"] = "Server", ["secondary"] = "192.0.2.11" })
        with { EventType = "create", IpAddress = "192.0.2.10" };
    foreach (var level in new[] { "Off", "Basic", "Verbose" })
    {
        var log = new SelectionLog();
        var options = Options.Create(new ConversionRulesOptions { AddDefaultDirectives = true });
        var converter = new CmdbToZabbixConverter(new T4TemplateRenderer(options), options,
            NullCmdbZabbixHostBindingResolver.Instance, log,
            Options.Create(new ExtendedDebugLoggingOptions { Enabled = level != "Off", Level = level == "Off" ? "Basic" : level }));
        var result = (await converter.ConvertAsync(source, rules, CancellationToken.None)).Single();
        if (!result.ShouldPublish) throw new InvalidOperationException(result.SkipReason);
        var p = JsonNode.Parse(result.Value!)!["params"]!;
        if (p["templates"]!.AsArray().Count != 2 || p["templates"]![0]!["templateid"]!.ToString() != "1"
            || p["groups"]![0]!["groupid"]!.ToString() != "42" || p["status"]!.ToString() != "1"
            || p["proxyid"]!.ToString() != "17" || p["tls_connect"]!.ToString() != "2"
            || p["interfaces"]![0]!["port"]!.ToString() != "161" || p["interfaces"]![0]!["ip"]!.ToString() != "192.0.2.11"
            || p["inventory"]!["os"]!.ToString() != "linux"
            || p["tags"]!.AsArray().Count != 1 || p["tags"]![0]!["tag"]!.ToString() != "real")
            throw new InvalidOperationException($"Unexpected effective assignments: {p}");
        if (log.Contains("never-log-me") || log.Contains("192.0.2.10")
            || (level == "Off" && log.Messages.Count != 0)
            || (level != "Off" && !log.Contains("evaluated 2 disabled 1 matched 2 empty 1 selected 1 outputs 2"))
            || (level == "Basic" && log.Contains("reason "))
            || (level == "Verbose" && (!log.Contains("reason empty_output decision continue")
                || !log.Contains("reason disabled") || !log.Contains("reason selected decision stop_first_match")
                || !log.Contains("collection interfaceSelectionRules index 1") || !log.Contains("collection interfaceProfileSelectionRules index 0"))))
            throw new InvalidOperationException($"Invalid selection diagnostics for {level}.");
    }
}

static async Task HostNameCases()
{
    var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
    var path = Path.Combine(AppContext.BaseDirectory, "host-name-cases.json");
    var fixtures = JsonNode.Parse(await File.ReadAllTextAsync(path))!;
    var converter = CreateConverter();
    foreach (var item in fixtures["cases"]!.AsArray())
    {
        var rules = JsonSerializer.SerializeToNode(ProfileSelectionFixture(), options)!;
        rules["normalization"] = fixtures["normalization"]!.DeepClone();
        var profile = rules["hostProfiles"]![0]!;
        profile["hostNameTemplate"] = item!["hostNameTemplate"]?.GetValue<string>() ?? "";
        profile["hostNaming"] = item["hostNaming"]?.DeepClone();
        var source = UpdateEvent(new() { ["id"] = "5", ["className"] = "Server" })
            with { EventType = "create", Code = item["code"]!.GetValue<string>(), EntityId = "5" };
        var result = await converter.ConvertAsync(source, rules.Deserialize<ConversionRulesDocument>(options)!, CancellationToken.None);
        var expected = item["expected"]!.GetValue<string>();
        var actual = JsonNode.Parse(result.Single().Value ?? "{}")?["params"]?["host"]?.GetValue<string>();
        if (actual != expected) throw new InvalidOperationException($"Expected {expected}, got {actual}.");
    }
}

static async Task ConverterAppliesProfileScopedSelections()
{
    var converter = CreateConverter();
    var rules = ProfileSelectionFixture();
    var source = UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server"
    }) with { EventType = "create" };

    var results = await converter.ConvertAsync(source, rules, CancellationToken.None);
    if (results.Count != 1 || !results[0].ShouldPublish)
    {
        throw new InvalidOperationException("Expected profile-scoped selections to publish a host.create request.");
    }

    using var document = JsonDocument.Parse(results[0].Value ?? throw new InvalidOperationException("Expected a rendered Zabbix request payload."));
    var parameters = document.RootElement.GetProperty("params");
    if (parameters.GetProperty("groups")[0].GetProperty("groupid").GetString() != "42"
        || parameters.GetProperty("templates")[0].GetProperty("templateid").GetString() != "10564"
        || parameters.GetProperty("tags")[0].GetProperty("value").GetString() != "main")
    {
        throw new InvalidOperationException("Profile-scoped template, group, or tag selection was not rendered into host.create.");
    }

    rules.TemplateSelectionRules[0] = new SelectionRule
    {
        Name = "conditional-ping",
        When = ProfileCondition("main", new ConditionExpression
        {
            Operator = "all",
            Items =
            [
                new ConditionExpression { Operator = "ipv4In", Field = "ipAddress", Value = "${MonitoringNetwork}" },
                new ConditionExpression { Operator = "regex", Field = "dnsName", Pattern = "^${NodeName}[.]example$" }
            ]
        }),
        Templates = [new LookupItem { Name = "ICMP Ping", TemplateId = "10564" }]
    };
    foreach (var (ip, network, dns, expected) in new[]
    {
        ("10.0.0.63", "10.0.0.0/0.0.0.63", "srv.01.example", true),
        ("10.0.0.64", "10.0.0.0/0.0.0.63", "srv.01.example", false),
        ("10.0.0.63", "", "srv.01.example", false),
        ("10.0.0.63", "10.0.0.0/26", "srvX01.example", false)
    })
    {
        var card = source with
        {
            IpAddress = ip,
            DnsName = dns,
            SourceFields = new Dictionary<string, string>(source.SourceFields)
            {
                ["MonitoringNetwork"] = network,
                ["NodeName"] = "srv.01"
            }
        };
        var result = (await converter.ConvertAsync(card, rules, CancellationToken.None)).Single();
        if (result.ShouldPublish != expected || (!expected && result.SkipReason != "no_template_rule_matched"))
            throw new InvalidOperationException($"Unexpected conditional template selection for {ip}, {network}, {dns}.");
        if (!expected) continue;
        using var payload = JsonDocument.Parse(result.Value!);
        if (payload.RootElement.GetProperty("params").GetProperty("templates")[0].GetProperty("templateid").GetString() != "10564")
            throw new InvalidOperationException("Expected ICMP Ping in host.create for a matching network and DNS name.");
    }
}

static async Task ConverterSkipsProfileWithoutTemplateRule()
{
    var converter = CreateConverter();
    var rules = new ConversionRulesDocument
    {
        SchemaVersion = "test",
        RulesVersion = "test",
        Name = "no-template-rule",
        EventRoutingRules =
        [
            new EventRoutingRule
            {
                EventType = "create",
                Method = "host.create",
                TemplateName = "hostCreateJsonRpcRequestLines",
                Publish = true
            }
        ],
        HostProfiles =
        [
            new HostProfileRule
            {
                Name = "main",
                When = new RuleCondition { Expression = new ConditionExpression { Operator = "always" } }
            }
        ],
        TemplateSelectionRules =
        [
            new SelectionRule
            {
                Name = "legacy-template",
                When = new RuleCondition { Expression = new ConditionExpression { Operator = "always" } },
                Templates = [new LookupItem { Name = "ICMP Ping", TemplateId = "10564" }]
            }
        ]
    };
    var source = UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server"
    }) with { EventType = "create" };

    var results = await converter.ConvertAsync(source, rules, CancellationToken.None);
    if (results.Count != 1 || results[0].ShouldPublish || results[0].SkipReason != "no_template_rule_matched")
    {
        throw new InvalidOperationException("Expected no_template_rule_matched and no Zabbix request when no template rule matches.");
    }
}

static async Task LifecyclePolicies()
{
    var options = Options.Create(new ConversionRulesOptions { SourceId = "unit" });
    var converter = new CmdbToZabbixConverter(new T4TemplateRenderer(options), options);
    var rules = JsonSerializer.Deserialize<ConversionRulesDocument>("""
        {
          "hostLifecycle":{"onEntityDelete":"disable","onNoMatch":"delete"},
          "eventRoutingRules":[{"eventType":"update","method":"host.update","publish":true},
                                {"eventType":"delete","method":"host.delete","publish":false}],
          "hostProfiles":[
            {"name":"main","when":{"expression":{"operator":"all","items":[
              {"operator":"equals","field":"className","value":"Server"},
              {"operator":"equals","field":"level","value":"high"}]}}},
            {"name":"second","when":{"expression":{"operator":"equals","field":"className","value":"Server"}},
             "hostLifecycle":{"onEntityDelete":"ignore","onNoMatch":"disable"}},
            {"name":"old","enabled":false},{"name":"other","when":{"expression":{"operator":"equals","field":"class_name","value":"Printer"}}}
          ]
        }
        """, JsonSerializerOptions.Web)!;
    var source = UpdateEvent(new() { ["id"]="7", ["className"]="Server", ["level"]="low" })
        with { RulesRevision = new string('a',64), DeliveryId = "test:1:1" };
    Task<IReadOnlyList<ZabbixConversionResult>> Run(CmdbSourceEvent input) => converter.ConvertAsync(input, rules, default);
    static string? Meta(ZabbixConversionResult result, string name) =>
        JsonNode.Parse(result.Value!)!["cmdb2monitoring"]!["lifecycle"]![name]?.GetValue<string>();
    var update = await Run(source);
    if (update.Count != 2 || Meta(update[0],"action") != "delete" || Meta(update[0],"reason") != "profile_condition_failed"
        || Meta(update[1],"action") != "disable" || Meta(update[1],"reason") != "no_template_rule_matched"
        || update.Any(result => result.Method != "host.get") || Meta(update[0],"operationId") != Meta((await Run(source))[0],"operationId"))
        throw new Exception("Unexpected decision or unstable operation ID.");
    var delete = await Run(source with {EventType="delete"});
    if (Meta(delete[0],"action") != "disable" || delete[1].ShouldPublish) throw new Exception("Incorrect entity deletion.");
    var missing = await Run(UpdateEvent(new() { ["id"]="7", ["className"]="Server" }));
    if (missing[0].SkipReason != "lifecycle_data_unavailable" || (await Run(source with { UnavailableFields=new HashSet<string>{"level"} }))[0].ShouldPublish)
        throw new Exception("Unknown values must not trigger a destructive policy.");
    if ((await Run(source with {ApprovalProfile="main"})).Count != 1) throw new Exception("Rechecked other profiles.");
}

static async Task ConverterKeepsDeleteCleanupWithoutTemplateRule()
{
    var converter = CreateConverter();
    var rules = new ConversionRulesDocument
    {
        SchemaVersion = "test",
        RulesVersion = "test",
        Name = "delete-without-template-rule",
        EventRoutingRules =
        [
            new EventRoutingRule
            {
                EventType = "delete",
                Method = "host.delete",
                TemplateName = "hostDeleteJsonRpcRequestLines",
                Publish = true
            }
        ],
        HostProfiles =
        [
            new HostProfileRule
            {
                Name = "main",
                When = new RuleCondition { Expression = new ConditionExpression { Operator = "always" } }
            }
        ],
        T4Templates = new T4TemplateSet
        {
            HostDeleteJsonRpcRequestLines = ["{}"]
        }
    };
    var source = UpdateEvent(new()
    {
        ["id"] = "server-1",
        ["className"] = "Server"
    }) with { EventType = "delete", ZabbixHostId = "101" };

    var results = await converter.ConvertAsync(source, rules, CancellationToken.None);
    if (results.Count != 1 || !results[0].ShouldPublish)
    {
        throw new InvalidOperationException("Expected delete cleanup to publish even when no template rule matches.");
    }
}

static CmdbSourceFieldResolver CreateResolver(FakeCmdbuild cmdb, int lookupCacheTtlSeconds = 0)
{
    var httpClient = new HttpClient(cmdb)
    {
        BaseAddress = new Uri("http://cmdbuild.test")
    };
    return new CmdbSourceFieldResolver(
        httpClient,
        Options.Create(new CmdbuildOptions
        {
            BaseUrl = "http://cmdbuild.test",
            Username = "admin",
            Password = Guid.NewGuid().ToString("N"),
            RequestTimeoutMs = 5000,
            MaxPathDepth = 2,
            Enabled = true,
            LookupCacheTtlSeconds = lookupCacheTtlSeconds
        }),
        Options.Create(new ExtendedDebugLoggingOptions()),
        NullLogger<CmdbSourceFieldResolver>.Instance);
}

static async Task FailedBindingLookup()
{
    var options = Options.Create(new ConversionRulesOptions { SourceId = "test-cmdb" });
    var cmdb = new FakeCmdbuild();
    using var client = new HttpClient(cmdb);
    var resolver = new CmdbZabbixHostBindingResolver(client, Options.Create(new CmdbuildOptions
    {
        BaseUrl = "https://fixture.invalid", Username = "test", Password = Guid.NewGuid().ToString("N")
    }), NullLogger<CmdbZabbixHostBindingResolver>.Instance);
    var converter = new CmdbToZabbixConverter(new T4TemplateRenderer(options), options, resolver);
    var rules = ProfileSelectionFixture();
    rules.EventRoutingRules[0] = new EventRoutingRule
    {
        EventType = "update", Method = "host.update", Publish = true,
        FallbackMethod = "host.get", FallbackTemplateName = "hostGetByHostJsonRpcRequestLines"
    };
    var source = UpdateEvent(new() { ["id"] = "server-1", ["className"] = "Server" });
    var result = (await converter.ConvertAsync(source, rules, CancellationToken.None)).Single();
    AssertEqual("host_binding_lookup_failed", result.SkipReason, "Binding lookup failure");
    AssertEqual(false, result.ShouldPublish, "Binding lookup must not cause a create");
    async Task CheckBinding(bool main, string data, string? expected, bool invalid = false)
    {
        cmdb.BindingData = data;
        try
        {
            var value = await resolver.ResolveHostIdAsync(source, "main", main, CancellationToken.None);
            if (invalid) throw new Exception("Invalid binding accepted: " + data);
            AssertEqual(expected, value, "Resolved host ID");
        }
        catch (HostBindingLookupException) when (invalid) { }
    }
    await CheckBinding(true, "{}", null, true);
    await CheckBinding(true, """{"zabbix_main_hostid":null}""", null);
    await CheckBinding(true, """{"zabbix_main_hostid":""}""", null);
    await CheckBinding(true, """{"zabbix_main_hostid":321}""", "321");
    await CheckBinding(true, """{"zabbix_main_hostid":"invalid"}""", null, true);
    await CheckBinding(false, "[]", null);
    const string card = """{"OwnerClass":"Server","OwnerCardId":"server-1","HostProfile":"main","BindingStatus":"active"}""";
    string Binding(string id) => card[..^1] + ",\"ZabbixHostId\":" + id + "}";
    await CheckBinding(false, "[" + card + "]", null, true);
    await CheckBinding(false, "[" + Binding("321").Replace("Server", "Other") + "]", null, true);
    await CheckBinding(false, "[" + card.Replace("active", "deleted") + "]", null);
    await CheckBinding(false, "[" + Binding("null") + "]", null, true);
    await CheckBinding(false, "[" + Binding("321") + "]", "321");
    await CheckBinding(false, "[" + Binding("321") + "," + Binding("456") + "]", null, true);
    cmdb.BindingData = "{}";
    AssertEqual("host_binding_lookup_failed", (await converter.ConvertAsync(source, rules, CancellationToken.None))
        .Single().SkipReason, "Missing field must block automatic creation");
}

static CmdbToZabbixConverter CreateConverter()
{
    return new CmdbToZabbixConverter(
        new T4TemplateRenderer(Options.Create(new ConversionRulesOptions
        {
            AddDefaultDirectives = true
        })),
        Options.Create(new ConversionRulesOptions
        {
            AddDefaultDirectives = true
        }));
}

static ConversionRulesDocument RulesWithFields(Dictionary<string, SourceFieldRule> fields)
{
    return new ConversionRulesDocument
    {
        SchemaVersion = "test",
        RulesVersion = "test",
        Name = "cmdb-resolver-update-tests",
        Source = new SourceRules
        {
            Fields = fields
        }
    };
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

static CmdbSourceEvent UpdateEvent(Dictionary<string, string> fields)
{
    return new CmdbSourceEvent(
        Source: "cmdbuild",
        EventType: "update",
        EntityType: "Server",
        EntityId: fields.GetValueOrDefault("id"),
        Code: "server-1",
        ClassName: fields.GetValueOrDefault("className"),
        IpAddress: null,
        DnsName: null,
        ZabbixHostId: null,
        Description: null,
        OperatingSystem: null,
        ZabbixTag: null,
        SourceFields: fields,
        ReceivedAt: DateTimeOffset.UtcNow,
        Payload: JsonDocument.Parse("{}").RootElement.Clone());
}

static void AssertField(CmdbSourceEvent source, string fieldName, string expected)
{
    if (!source.SourceFields.TryGetValue(fieldName, out var actual))
    {
        throw new InvalidOperationException($"Expected field '{fieldName}' to be present with value '{expected}'.");
    }

    if (!string.Equals(actual, expected, StringComparison.Ordinal))
    {
        throw new InvalidOperationException($"Expected field '{fieldName}' to be '{expected}', got '{actual}'.");
    }
}

static void AssertFieldMissing(CmdbSourceEvent source, string fieldName)
{
    if (source.SourceFields.ContainsKey(fieldName))
    {
        throw new InvalidOperationException($"Expected field '{fieldName}' to be removed.");
    }
}

static void AssertNoRequests(FakeCmdbuild cmdb)
{
    if (cmdb.RequestPaths.Count != 0)
    {
        throw new InvalidOperationException($"Expected no CMDBuild requests, got [{string.Join(", ", cmdb.RequestPaths)}].");
    }
}

static void AssertEqual<T>(T expected, T actual, string label)
{
    if (!EqualityComparer<T>.Default.Equals(expected, actual))
    {
        throw new InvalidOperationException($"{label}: expected '{expected}', got '{actual}'.");
    }
}

static void AssertDynamicGroup(IReadOnlyList<ZabbixConversionResult> results, string expectedName)
{
    if (results.Count != 1)
    {
        throw new InvalidOperationException($"Expected one conversion result, got {results.Count}.");
    }

    var result = results[0];
    if (!result.ShouldPublish || string.IsNullOrWhiteSpace(result.Value))
    {
        throw new InvalidOperationException($"Expected publishable conversion result, got skip '{result.SkipReason}'.");
    }

    using var document = JsonDocument.Parse(result.Value);
    var groups = document.RootElement.GetProperty("params").GetProperty("groups");
    var names = groups.EnumerateArray()
        .Select(item => item.GetProperty("name").GetString())
        .Where(item => !string.IsNullOrWhiteSpace(item))
        .ToArray();
    if (!names.Contains(expectedName, StringComparer.Ordinal))
    {
        throw new InvalidOperationException(
            $"Expected dynamic host group '{expectedName}', got [{string.Join(", ", names)}].");
    }
}

static void AssertInterfaceIp(IReadOnlyList<ZabbixConversionResult> results, string expectedIp)
{
    if (results.Count != 1)
    {
        throw new InvalidOperationException($"Expected one conversion result, got {results.Count}.");
    }

    var result = results[0];
    if (!result.ShouldPublish || string.IsNullOrWhiteSpace(result.Value))
    {
        throw new InvalidOperationException($"Expected publishable conversion result, got skip '{result.SkipReason}'.");
    }

    using var document = JsonDocument.Parse(result.Value);
    var interfaces = document.RootElement.GetProperty("params").GetProperty("interfaces");
    var ips = interfaces.EnumerateArray()
        .Select(item => item.GetProperty("ip").GetString())
        .Where(item => !string.IsNullOrWhiteSpace(item))
        .ToArray();
    if (!ips.Contains(expectedIp, StringComparer.Ordinal))
    {
        throw new InvalidOperationException(
            $"Expected interface IP '{expectedIp}', got [{string.Join(", ", ips)}].");
    }
}

static void AssertMainProfileMetadata(IReadOnlyList<ZabbixConversionResult> results, bool expected)
{
    if (results.Count != 1)
    {
        throw new InvalidOperationException($"Expected one conversion result, got {results.Count}.");
    }

    var result = results[0];
    if (!result.ShouldPublish || string.IsNullOrWhiteSpace(result.Value))
    {
        throw new InvalidOperationException($"Expected publishable conversion result, got skip '{result.SkipReason}'.");
    }

    using var document = JsonDocument.Parse(result.Value);
    var actual = document.RootElement
        .GetProperty("cmdb2monitoring")
        .GetProperty("isMainProfile")
        .GetBoolean();
    if (actual != expected)
    {
        throw new InvalidOperationException($"Expected isMainProfile={expected}, got {actual}.");
    }
}

sealed class FakeCmdbuild : HttpMessageHandler
{
    public string? BindingData { get; set; }
    public int Revision { get; set; } = 1;

    public List<string> RequestPaths { get; } = [];

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var path = request.RequestUri?.AbsolutePath ?? string.Empty;
        RequestPaths.Add(path);
        var json = path switch
        {
            "/classes/Server/cards/server-1" or "/classes/ZabbixHostBinding/cards" when BindingData != null =>
                "{\"success\":true,\"data\":" + BindingData + "}",
            "/classes/Server/cards/server-1" => """{"success":false,"data":{}}""",
            "/classes/Server/attributes" => DataArray(
                new { name = "addressRef", type = "reference", targetClass = "Address" }),
            "/classes/Address/attributes" => DataArray(
                new { name = "Ip", type = "string" }),
            "/classes/Address/cards/address-1" => DataObject(new
            {
                _id = "address-1",
                Ip = Revision == 1 ? "10.20.0.10" : "10.20.0.20"
            }),
            "/classes/Server/cards/server-1/relations" when Revision == 3 => """{"success":false,"data":[]}""",
            "/classes/Server/cards/server-1/relations" when Revision == 4 => """{"success":true}""",
            "/classes/Service/cards/service-1" when Revision == 5 => DataObject(new { _id = "service-1" }),
            "/classes/Service/cards/service-1" when Revision == 6 => DataObject(new { _id = "service-1", Name = (string?)null }),
            "/classes/Server/cards/server-1/relations" => DataArray(new
            {
                source = new { _type = "Server", _id = "server-1" },
                destination = new { _type = "Service", _id = "service-1" }
            }),
            "/classes/Service/attributes" => DataArray(
                new { name = "Name", type = "string" }),
            "/classes/Service/cards/service-1" => DataObject(new
            {
                _id = "service-1",
                Name = Revision == 1 ? "Payments old" : "Payments new"
            }),
            "/lookup_types/LifecycleState/values" => Revision == 1
                ? DataArray(
                    new { _id = "1", code = "active", description = "Active" },
                    new { _id = "2", code = "standby-old", description = "Standby old" })
                : DataArray(
                    new { _id = "1", code = "active", description = "Active" },
                    new { _id = "2", code = "business-hours", description = "Business hours" }),
            _ => throw new InvalidOperationException($"Unexpected CMDBuild request: {path}")
        };

        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json")
        });
    }

    private static string DataArray(params object[] items)
    {
        return JsonSerializer.Serialize(new { success = true, data = items });
    }

    private static string DataObject(object item)
    {
        return JsonSerializer.Serialize(new { success = true, data = item });
    }
}

sealed class SelectionLog : ILogger<CmdbToZabbixConverter>
{
    public List<string> Messages { get; } = [];
    public bool Contains(string value) => Messages.Any(message => message.Contains(value, StringComparison.Ordinal));
    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
    public bool IsEnabled(LogLevel logLevel) => true;
    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
        Func<TState, Exception?, string> formatter) => Messages.Add(formatter(state, exception));
}
