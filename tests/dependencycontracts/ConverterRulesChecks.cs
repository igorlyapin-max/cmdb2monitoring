using System.Text.Json.Nodes;
using CmdbKafka2Zabbix.Conversion;
using CmdbKafka2Zabbix.Rules;

static class ConverterRulesChecks
{
    private static JsonObject Candidate() => JsonNode.Parse("""
        {
          "source": { "fields": {
            "zabbixHostId": { "source": "hostid" },
            "local": { "cmdbPath": "Server.{domain:Office}.Team.Name" },
            "foreign": { "cmdbPath": "Router.Site" },
            "Enabled": { "source": "Enabled" }
          } },
          "eventRoutingRules": [{
            "eventType": "update", "method": "host.update", "templateName": "hostUpdateJsonRpcRequestLines",
            "requiresZabbixHostId": true, "fallbackMethod": "host.get", "fallbackTemplateName": "hostGetByHostJsonRpcRequestLines"
          }],
          "hostProfiles": [
            { "name": "main", "enabled": true, "hostNaming": { "host": "same" },
              "when": { "expression": { "operator": "equals", "field": "className", "value": "Server" } } },
            { "name": "mgmt", "isMainProfile": false, "hostNaming": { "host": "SAME" },
              "when": { "expression": { "operator": "equals", "field": "className", "value": "Server" } } }
          ],
          "templateSelectionRules": [
            { "when": { "expression": { "operator": "all", "items": [
              { "operator": "equals", "field": "hostProfile", "value": "main" }
            ] } }, "templates": [{ "templateId": "41" }] },
            { "when": { "expression": { "operator": "all", "items": [
              { "operator": "equals", "field": "hostProfile", "value": "mgmt" }
            ] } }, "templates": [{ "templateId": "42" }] }
          ],
          "t4Templates": { "hostUpdateJsonRpcRequestLines": ["standard"], "hostGetByHostJsonRpcRequestLines": ["standard"] }
        }
        """)!.AsObject();

    private static ConversionRulesDocument Parse(JsonObject candidate) =>
        GitConversionRulesProvider.ParseAndValidate(candidate.ToJsonString(), "candidate", null);

    public static Task Schema()
    {
        static void Reject(Action<JsonObject> change, string diagnostic)
        {
            var candidate = Candidate();
            change(candidate);
            try
            {
                Parse(candidate);
            }
            catch (RulesArtifactException ex) when (ex.Stage == "validate_schema"
                && ex.InnerException?.Message.Contains(diagnostic, StringComparison.Ordinal) == true)
            {
                return;
            }
            throw new Exception($"Missing validation: {diagnostic}");
        }

        var valid = Candidate();
        valid["hostProfiles"]![0]!["interfaces"] = JsonNode.Parse("""
            [{"enabled": false, "when":{"expression":{"operator":"exists","field":"local"}}}]
            """);
        Parse(valid);
        foreach (var duplicate in new[] { "main", "MAIN", " Main " })
            Reject(c => c["hostProfiles"]![1]!["name"] = duplicate, "hostProfiles[1].name is a duplicate");
        Reject(c => c["hostProfiles"]![0]!["name"] = " ", "hostProfiles[0].name is required");
        Reject(c => c["hostProfiles"]![0]!["Enabled"] = false, "hostProfiles[0].Enabled must be spelled enabled");
        Reject(c => c["templateSelectionRules"]![0]!["ENABLED"] = false, "templateSelectionRules[0].ENABLED");
        Reject(c => c["hostProfiles"]![1]!["interfaces"] = JsonNode.Parse("""[{"eNabled":true}]"""),
            "hostProfiles[1].interfaces[0].eNabled");
        Reject(c => c["hostProfiles"]![0]!["when"]!["expression"] = JsonNode.Parse("""
            {"operator":"all","items":[{"operator":"equals","field":"className","value":"Server"},
              {"operator":"any","items":[{"operator":"exists","field":"foreign"}]}]}
            """), "hostProfiles[0] field 'foreign' belongs to CMDBuild class 'Router'");
        Reject(c => c["hostProfiles"]![0]!["interfaces"] = JsonNode.Parse("""
            [{"when":{"expression":{"operator":"not","items":[{"operator":"empty","field":"foreign"}]}}}]
            """), "hostProfiles[0].interfaces[0] field 'foreign' belongs to CMDBuild class 'Router'");
        foreach (var path in new[] { "Server.{domain:Office}.{DOMAIN:Team}.Name", "Server.Site.{domain:Office}.Name" })
            Reject(c => c["source"]!["fields"]!["local"]!["cmdbPath"] = path, "source.fields.local.cmdbPath");
        return Task.CompletedTask;
    }

    public static async Task TriggerAliases()
    {
        foreach (var fields in new[]
        {
            """{"kind":{"source":"triggerType"}}""",
            """{"kind":{"source":"TRIGGERTYPE"}}""",
            """{"kind":{"source":"triggertype"}}""",
            """{"kind":{"source":"TriggerType","sources":["other"," TriGGerTYPE "]}}""",
            """{"kind":{"source":"safe","sources":["other","triggerType"]}}""",
            """{"triggerType":{}}""",
            """{"TRIGGERtype":{"sources":[]}}""",
            """{"triggerType":{"source":" ","sources":[""]}}"""
        })
        {
            var candidate = Candidate();
            candidate["source"]!["fields"] = JsonNode.Parse(fields);
            try { Parse(candidate); }
            catch (RulesArtifactException ex) when (ex.Stage == "validate_schema"
                && ex.InnerException?.Message.Contains("reserved payload alias 'triggerType'", StringComparison.OrdinalIgnoreCase) == true) { continue; }
            throw new Exception("Reserved alias accepted: " + fields);
        }

        var reader = new CmdbEventReader();
        await using var webhook = new WebhookFixture();
        foreach (var fields in new[]
        {
            """{"TriggerType":{}}""",
            """{"triggerType":{"source":"TriggerType"}}""",
            """{"triggerType":{"sources":["TriggerType"]}}"""
        })
        {
            var candidate = Candidate();
            candidate["source"]!["fields"] = JsonNode.Parse(fields);
            var rules = Parse(candidate);
            var card = reader.Read("""{"TriggerType":"dependency"}""", rules);
            var both = reader.Read("""{"payload":{"triggerType":"direct","TriggerType":"data"}}""", rules);
            if (card.RecalculationId is not null || card.SourceFields["TriggerType"] != "dependency"
                || both.SourceFields["TriggerType"] != "data")
                throw new Exception("TriggerType and triggerType were conflated");
            foreach (var key in new[] { "triggerType", "TRIGGERTYPE", "triggertype", "TriGGerTYPE" })
            {
                var control = reader.Read(new JsonObject { [key] = "direct" }.ToJsonString(), rules);
                if (control.SourceFields.ContainsKey("TriggerType")) throw new Exception($"Control key {key} read as data");

                var body = new JsonObject
                {
                    ["className"] = "Server", ["id"] = "7", ["eventType"] = "update",
                    ["TriggerType"] = "related", [key] = "direct"
                };
                await webhook.Post(body.ToJsonString());
                var (topic, message) = webhook.Kafka.Sent.Last();
                var delivered = reader.Read(message.Value, rules);
                if (topic != "normal" || delivered.SourceFields["TriggerType"] != "related")
                    throw new Exception($"Card attribute lost or misrouted alongside {key}");
                body[key] = "dependency";
                await webhook.Post(body.ToJsonString(), 400);
            }
        }
    }

    public static Task RenderedRoutes()
    {
        static bool Matches(JsonObject request, string method = "host.get") =>
            CmdbToZabbixConverter.MatchesRenderedRoute(request, "update", method);

        var lookup = JsonNode.Parse("""
            {"method":"host.get","cmdb2monitoring":{"fallbackForMethod":"host.update","createOnUpdateWhenMissing":true}}
            """)!.AsObject();
        var direct = JsonNode.Parse("""{"method":"host.update","cmdb2monitoring":{}}""")!.AsObject();
        if (!Matches(lookup) || !Matches(direct, "host.update") || Matches(direct))
            throw new Exception("Valid route rejected or substituted method accepted");

        foreach (var field in new[] { "method", "fallbackForMethod", "createOnUpdateWhenMissing" })
        {
            foreach (var json in new[] { "null", "42", "{}", "[]", "\"true\"" })
            {
                var broken = lookup.DeepClone().AsObject();
                var parent = field == "method" ? broken : broken["cmdb2monitoring"]!.AsObject();
                parent[field] = JsonNode.Parse(json);
                if (Matches(broken)) throw new Exception($"Accepted {field}={json}");
            }
        }
        direct["cmdb2monitoring"]!["createOnUpdateWhenMissing"] = "false";
        if (Matches(direct, "host.update")) throw new Exception("Malformed flag treated as absent");
        return Task.CompletedTask;
    }

    public static async Task MutationNames()
    {
        foreach (var omitted in new[] { "direct", "fallback", "both", "neither" })
        {
            var candidate = Candidate();
            if (omitted == "both") candidate["renameExistingHosts"] = false;
            if (omitted is "direct" or "fallback")
                candidate["hostProfiles"]![omitted == "direct" ? 0 : 1]!["hostNaming"]!["name"] = "${local}";
            var fixture = new ConversionFixture { Rules = Parse(candidate) };
            var input = ConversionFixture.Event();
            input["payload"]!["hostid"] = "1001";
            await fixture.Process(input);
            var sent = fixture.Kafka.Sent;
            var summary = JsonNode.Parse(sent.Last().Message.Value)!;
            if (omitted == "neither")
            {
                if (sent.Count != 1 || summary["skipped"]!.GetValue<int>() != 2
                    || summary["reasons"]![0]!.ToString() != "host_name_profile_conflict")
                    throw new Exception("Real mixed-profile collision accepted");
                continue;
            }

            if (sent.Count != 3 || summary["published"]!.GetValue<int>() != 2)
                throw new Exception($"False collision when omitting {omitted}");
            var direct = JsonNode.Parse(sent[0].Message.Value)!;
            var lookup = JsonNode.Parse(sent[1].Message.Value)!;
            var update = lookup["cmdb2monitoring"]!["fallbackUpdateParams"]!;
            if (direct["method"]!.ToString() != "host.update" || lookup["method"]!.ToString() != "host.get"
                || (direct["params"]!["host"] is not null) != (omitted == "fallback")
                || (update["host"] is not null) != (omitted == "direct")
                || lookup["params"]!["filter"]!["host"]![0]!.ToString() != "SAME")
                throw new Exception($"Unexpected mutation names when omitting {omitted}");
        }
    }
}
