using System.Security.Cryptography;
using System.Text.Json;
using CmdbKafka2Zabbix.Rules;

namespace CmdbKafka2Zabbix.Conversion;

public sealed partial class CmdbToZabbixConverter
{
    // Only mandatory class clauses establish scope. Other predicates describe eligibility, not ownership.
    private static bool BelongsToClass(CmdbSourceEvent source, HostProfileRule profile)
    {
        var clauses = Mandatory(profile.When.Expression)
            .Where(node => CanonicalFieldName(node.Field) == "className").ToArray();
        return clauses.All(node => ConditionEvaluator.Matches(node, field => ReadField(source, field)));

        static IEnumerable<ConditionExpression> Mandatory(ConditionExpression node) =>
            node.Operator.Equals("all", StringComparison.OrdinalIgnoreCase)
                ? node.Items.SelectMany(Mandatory) : [node];
    }

    private (string Action, string Reason) LifecycleDecision(CmdbSourceEvent source, ConversionRulesDocument rules,
        HostProfileRule profile, EventRoutingRule route, bool deleted)
    {
        if (deleted)
        {
            // Files predating hostLifecycle are migrated when the shared draft is next published.
            var action = profile.HostLifecycle?.OnEntityDelete ?? rules.HostLifecycle?.OnEntityDelete
                ?? (rules.HostLifecycle is null && route.Publish ? "delete" : "ignore");
            return (action, action == "ignore" ? "entity_delete_ignored" : "entity_deleted");
        }

        var policy = profile.HostLifecycle?.OnNoMatch ?? rules.HostLifecycle?.OnNoMatch ?? "ignore";
        var checkLoss = source.EventType.Equals("update", StringComparison.OrdinalIgnoreCase) && policy != "ignore";
        var unknown = false;
        bool Evaluate(RuleCondition condition)
        {
            var result = ConditionEvaluator.Matches(condition.Expression, field =>
            {
                var value = ReadField(source, field);
                var canonical = CanonicalFieldName(field);
                if (source.UnavailableFields.Contains(field) || source.UnavailableFields.Contains(canonical)
                    || checkLoss && value is null && !source.EmptyFields.Contains(field) && !source.EmptyFields.Contains(canonical))
                    unknown = true;
                return value;
            }, (_, _) => unknown = true);
            return result;
        }

        if (source.UnavailableFields.Count > 0 && rules.MonitoringSuppressionRules.Any(r => r.Enabled && !Evaluate(r.When) && unknown))
            return ("error", "lifecycle_data_unavailable");
        var eligible = Evaluate(profile.When);
        var reason = eligible ? "no_template_rule_matched" : "profile_condition_failed";
        if (unknown) return ("error", "lifecycle_data_unavailable");
        if (eligible && (checkLoss || source.UnavailableFields.Count > 0))
        {
            var matched = false;
            var selected = SelectTemplateSelection(source, rules, rule =>
            {
                if (!Evaluate(rule.When)) return false;
                matched = true;
                return true;
            });
            if (unknown || matched && selected.Templates.Count == 0)
                return ("error", "lifecycle_data_unavailable");
            if (selected.Templates.Count != 0)
                return source.ApprovalProfile is not null ? ("error", "lifecycle_stale") : ("apply", "");
        }
        if (eligible && !checkLoss && source.ApprovalProfile is null) return ("apply", "");

        if (source.ApprovalProfile is not null && (!checkLoss || policy != "delete")) return ("error", "lifecycle_stale");
        return (checkLoss ? policy : "ignore", reason);
    }

    private ZabbixConversionResult LifecycleRequest(CmdbSourceEvent source, ConversionRulesDocument rules,
        HostProfileRule profile, (string Action, string Reason) decision, string? boundId)
    {
        var model = new ZabbixHostCreateModel
        {
            ClassName = source.ClassName ?? source.EntityType ?? "", EntityId = source.EntityId, Code = source.Code,
            HostProfileName = ProfileName(profile), EventType = source.EventType,
            SchemaVersion = rules.SchemaVersion, RulesVersion = rules.RulesVersion
        };
        var doc = EnrichCmdb2MonitoringMetadata("{}", model, rules, IsMainProfile(profile));
        var metadata = doc["cmdb2monitoring"]!;
        var revision = source.RulesRevision ?? rules.RulesVersion;
        var operation = Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new[]
        {
            source.DeliveryId ?? source.CorrelationId, revision, metadata["identity"]?.ToString(), decision.Action, decision.Reason
        })));
        metadata["lifecycle"] = JsonSerializer.SerializeToNode(new
        {
            action = decision.Action, reason = decision.Reason, operationId = operation, revision, boundId,
            approval = source.ApprovalProfile is null ? null : source.RecalculationId
        });
        // This is an intent. Only the writer may resolve and mutate a single, verified host.
        doc["jsonrpc"] = "2.0";
        doc["method"] = "host.get";
        doc["id"] = operation;
        doc["params"] = JsonSerializer.SerializeToNode(new
        {
            tags = new[] { new { tag = "cmdb2monitoring.identity", value = metadata["identity"]?.ToString(), @operator = 1 } },
            limit = 2
        });
        return new(true, BuildKafkaKey(source, model), doc.ToJsonString(), "host.get", source.EntityId,
            source.EventType, null, model.HostProfileName, null);
    }
}
