using System.Text.Json;
using Cmdb2Monitoring.Kafka;

namespace CmdbKafka2Zabbix.Rules;

public static class ConversionRulesSchemaValidator
{
    private static readonly string[] LegacyConditionProperties =
    [
        "allRegex",
        "anyRegex",
        "fieldExists",
        "fieldsExist",
        "fallback"
    ];

    private static readonly string[] ProfileScopedRuleCollections =
    [
        "groupSelectionRules",
        "templateSelectionRules",
        "interfaceSelectionRules",
        "tagSelectionRules",
        "proxySelectionRules",
        "proxyGroupSelectionRules",
        "hostMacroSelectionRules",
        "inventorySelectionRules",
        "interfaceProfileSelectionRules",
        "hostStatusSelectionRules",
        "maintenanceSelectionRules",
        "tlsPskSelectionRules",
        "valueMapSelectionRules"
    ];

    public static IReadOnlyList<string> Validate(string json, ConversionRulesDocument rules)
    {
        var errors = new List<string>();
        using var document = JsonDocument.Parse(json);
        SelectionStrategies.ValidateCasing(document.RootElement, errors);
        if (rules.Defaults.Tags.Concat(rules.TagSelectionRules.SelectMany(rule => rule.Tags))
            .Any(item => string.Equals(item.Tag?.Trim(), "cmdb2monitoring.identity", StringComparison.OrdinalIgnoreCase)
                || string.Equals(item.Tag?.Trim(), "cmdb2monitoring.disabled", StringComparison.OrdinalIgnoreCase)))
            errors.Add("The tag cmdb2monitoring.identity or cmdb2monitoring.disabled is reserved for the Zabbix writer.");
        ValidateProperties(document.RootElement, "$", errors);
        ValidateSourceFields(rules, errors);
        ValidateConditionRules(rules, errors);
        ValidateEventRoutingRules(rules, errors);
        SelectionStrategies.Validate(rules.SelectionStrategies, "$", errors);
        for (var index = 0; index < rules.HostProfiles.Length; index++)
        {
            SelectionStrategies.Validate(rules.HostProfiles[index].SelectionStrategies, $"hostProfiles[{index}]", errors);
            if (rules.HostProfiles[index].HostNaming is not { } naming) continue;
            foreach (var pattern in naming.Name is null ? new[] { naming.Host } : new[] { naming.Host, naming.Name })
            {
                var fields = HostNamePattern.Fields(pattern);
                if (fields is null || fields.Any(field => !field.Equals("Code", StringComparison.OrdinalIgnoreCase)
                    && !rules.Source.Fields.Keys.Any(key => key.Equals(field, StringComparison.OrdinalIgnoreCase))))
                    errors.Add($"hostProfiles[{index}].hostNaming contains an invalid pattern or an unavailable source field.");
            }
        }
        return errors;
    }

    private static void ValidateProperties(JsonElement element, string path, List<string> errors)
    {
        if (element.ValueKind == JsonValueKind.Object)
        {
            foreach (var property in element.EnumerateObject())
            {
                var propertyPath = $"{path}.{property.Name}";
                if (property.Name.Equals("hostLifecycle", StringComparison.OrdinalIgnoreCase)
                    && (path == "$" || path.StartsWith("$.hostProfiles[", StringComparison.Ordinal))
                    && (!property.NameEquals("hostLifecycle") || property.Value.ValueKind != JsonValueKind.Object
                        || property.Value.EnumerateObject().Any(p => p.Name is not ("onEntityDelete" or "onNoMatch")
                            || p.Value.ValueKind != JsonValueKind.String || p.Value.GetString() is not ("ignore" or "disable" or "delete"))))
                    errors.Add($"{propertyPath}: expected onEntityDelete/onNoMatch with ignore, disable or delete.");
                if (property.Name.Equals("enabled", StringComparison.OrdinalIgnoreCase)
                    && !property.NameEquals("enabled") && !path.Equals("$.source.fields", StringComparison.OrdinalIgnoreCase))
                {
                    errors.Add($"{propertyPath} must be spelled enabled.");
                }
                if (LegacyConditionProperties.Contains(property.Name, StringComparer.OrdinalIgnoreCase))
                {
                    errors.Add($"{propertyPath} is not supported; use when.expression.");
                }

                if (string.Equals(path, "$.defaults", StringComparison.Ordinal)
                    && string.Equals(property.Name, "templates", StringComparison.OrdinalIgnoreCase))
                {
                    errors.Add("$.defaults.templates is not supported; declare every monitoring template in templateSelectionRules.");
                }

                if (property.Value.ValueKind == JsonValueKind.String
                    && string.Equals(property.Name, "templatesRef", StringComparison.OrdinalIgnoreCase)
                    && string.Equals(property.Value.GetString(), "defaults.templates", StringComparison.OrdinalIgnoreCase))
                {
                    errors.Add($"{propertyPath} is not supported; declare every monitoring template in templateSelectionRules.");
                }

                ValidateProperties(property.Value, propertyPath, errors);
            }
        }
        else if (element.ValueKind == JsonValueKind.Array)
        {
            var index = 0;
            foreach (var item in element.EnumerateArray())
            {
                ValidateProperties(item, $"{path}[{index}]", errors);
                index++;
            }
        }
    }

    private static void ValidateSourceFields(ConversionRulesDocument rules, List<string> errors)
    {
        foreach (var (name, field) in rules.Source.Fields)
        {
            // Same discriminator as CmdbWebhookEnvelope: only the exact card attribute is exempt.
            var reserved = field.PayloadAliases(name).FirstOrDefault(alias =>
                alias != "TriggerType" && alias.Equals("triggerType", StringComparison.OrdinalIgnoreCase));
            if (reserved is not null)
                errors.Add($"source.fields.{name} uses reserved payload alias '{reserved}'.");
            if (string.IsNullOrWhiteSpace(field.CmdbPath)) continue;
            var segments = field.CmdbPath.Split('.', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
            var hasDomain = false;
            for (var index = 0; index < segments.Length; index++)
            {
                var segment = segments[index];
                if (!segment.StartsWith("{domain:", StringComparison.OrdinalIgnoreCase)) continue;
                if (hasDomain || index > 1 || !segment.EndsWith('}') || string.IsNullOrWhiteSpace(segment["{domain:".Length..^1]))
                {
                    errors.Add($"source.fields.{name}.cmdbPath has an unsupported domain path; only one domain is allowed, before reference attributes.");
                    break;
                }
                hasDomain = true;
            }
        }
    }

    private static void ValidateConditionRules(ConversionRulesDocument rules, List<string> errors)
    {
        ValidateConditions(rules.MonitoringSuppressionRules, "monitoringSuppressionRules", rule => rule.When, errors);
        ValidateConditions(rules.HostProfiles, "hostProfiles", rule => rule.When, errors);
        var profileNames = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (var index = 0; index < rules.HostProfiles.Length; index++)
        {
            var profile = rules.HostProfiles[index];
            var path = $"hostProfiles[{index}]";
            var name = profile.Name?.Trim();
            if (string.IsNullOrEmpty(name))
                errors.Add($"{path}.name is required.");
            else if (!profileNames.TryAdd(name, index))
                errors.Add($"{path}.name is a duplicate of hostProfiles[{profileNames[name]}].name.");
            ValidateProfileFields(profile.When.Expression, profile, path, rules, errors);
            ValidateConditions(profile.Interfaces, $"{path}.interfaces", rule => rule.When, errors);
            for (var i = 0; i < profile.Interfaces.Length; i++)
                ValidateProfileFields(profile.Interfaces[i].When.Expression, profile, $"{path}.interfaces[{i}]", rules, errors);
        }

        ValidateConditions(rules.GroupSelectionRules, "groupSelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.TemplateSelectionRules, "templateSelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.InterfaceSelectionRules, "interfaceSelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.InterfaceAddressRules, "interfaceAddressRules", rule => rule.When, errors);
        ValidateConditions(rules.TagSelectionRules, "tagSelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.ProxySelectionRules, "proxySelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.ProxyGroupSelectionRules, "proxyGroupSelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.HostMacroSelectionRules, "hostMacroSelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.InventorySelectionRules, "inventorySelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.InterfaceProfileSelectionRules, "interfaceProfileSelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.HostStatusSelectionRules, "hostStatusSelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.MaintenanceSelectionRules, "maintenanceSelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.TlsPskSelectionRules, "tlsPskSelectionRules", rule => rule.When, errors);
        ValidateConditions(rules.ValueMapSelectionRules, "valueMapSelectionRules", rule => rule.When, errors);
        ValidateProfileScopedRules(rules, errors);
    }

    private static void ValidateEventRoutingRules(ConversionRulesDocument rules, List<string> errors)
    {
        if (!rules.EventRoutingRules.Any(r => string.Equals(r.EventType, "delete", StringComparison.OrdinalIgnoreCase))
            && (rules.HostLifecycle?.OnEntityDelete is "disable" or "delete"
                || rules.HostProfiles.Any(p => p.Enabled && p.HostLifecycle?.OnEntityDelete is "disable" or "delete")))
            errors.Add("Active onEntityDelete policy requires a delete route.");

        var duplicateEventTypes = rules.EventRoutingRules
            .Select((route, index) => new { EventType = (route.EventType ?? string.Empty).Trim(), Index = index })
            .Where(item => !string.IsNullOrWhiteSpace(item.EventType))
            .GroupBy(item => item.EventType, StringComparer.OrdinalIgnoreCase)
            .Where(group => group.Count() > 1);
        foreach (var duplicate in duplicateEventTypes)
        {
            errors.Add($"eventRoutingRules declares duplicate eventType '{duplicate.Key}' at indexes {string.Join(", ", duplicate.Select(item => item.Index))}.");
        }

        var t4 = rules.T4Templates;
        for (var i = 0; i < rules.EventRoutingRules.Length; i++)
        {
            var route = rules.EventRoutingRules[i];
            if (!route.Publish) continue;
            var method = ZabbixEventRoute.Method(route.EventType);
            (string template, string[] lines) = method switch
            {
                "host.create" => ("hostCreateJsonRpcRequestLines", t4.HostCreateJsonRpcRequestLines),
                "host.update" => ("hostUpdateJsonRpcRequestLines", t4.HostUpdateJsonRpcRequestLines),
                "host.delete" => ("hostDeleteJsonRpcRequestLines", t4.HostDeleteJsonRpcRequestLines),
                _ => (string.Empty, Array.Empty<string>())
            };
            if (method is null)
            {
                errors.Add($"eventRoutingRules[{i}] has an unsupported event type.");
                continue;
            }
            var needsId = method != "host.create";
            var fallbackValid = needsId
                ? route.FallbackMethod == "host.get" && route.FallbackTemplateName == "hostGetByHostJsonRpcRequestLines"
                    && t4.HostGetByHostJsonRpcRequestLines is { Length: > 0 }
                : string.IsNullOrEmpty(route.FallbackMethod) && string.IsNullOrEmpty(route.FallbackTemplateName);
            if (route.Method != method || route.TemplateName != template || lines is not { Length: > 0 }
                || route.RequiresZabbixHostId != needsId || !fallbackValid)
                errors.Add($"eventRoutingRules[{i}] requires {method}, {template}, requiresZabbixHostId={needsId}, "
                    + (needsId ? "host.get fallback with hostGetByHostJsonRpcRequestLines." : "no fallback."));
        }

        var activeProfiles = rules.HostProfiles.Where(profile => profile.Enabled).ToArray();
        if (activeProfiles.Length == 0)
        {
            return;
        }

        var enabledEventTypes = rules.EventRoutingRules
            .Where(route => route.Publish)
            .Select(route => (route.EventType ?? string.Empty).Trim())
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (!enabledEventTypes.Contains("create") && !enabledEventTypes.Contains("update"))
        {
            errors.Add("Active hostProfiles require a publish-enabled create or update event route.");
        }
    }

    private static void ValidateConditions<TRule>(
        IEnumerable<TRule> rules,
        string collection,
        Func<TRule, RuleCondition> condition,
        List<string> errors)
    {
        var index = 0;
        foreach (var rule in rules)
        {
            ValidateExpression(condition(rule).Expression, $"{collection}[{index}].when.expression", errors);
            index++;
        }
    }

    private static void ValidateProfileScopedRules(ConversionRulesDocument rules, List<string> errors)
    {
        ValidateProfileScopedRules(rules.GroupSelectionRules, ProfileScopedRuleCollections[0], rules, errors);
        ValidateProfileScopedRules(rules.TemplateSelectionRules, ProfileScopedRuleCollections[1], rules, errors);
        ValidateProfileScopedRules(rules.InterfaceSelectionRules, ProfileScopedRuleCollections[2], rules, errors);
        ValidateProfileScopedRules(rules.TagSelectionRules, ProfileScopedRuleCollections[3], rules, errors);
        ValidateProfileScopedRules(rules.ProxySelectionRules, ProfileScopedRuleCollections[4], rules, errors);
        ValidateProfileScopedRules(rules.ProxyGroupSelectionRules, ProfileScopedRuleCollections[5], rules, errors);
        ValidateProfileScopedRules(rules.HostMacroSelectionRules, ProfileScopedRuleCollections[6], rules, errors);
        ValidateProfileScopedRules(rules.InventorySelectionRules, ProfileScopedRuleCollections[7], rules, errors);
        ValidateProfileScopedRules(rules.InterfaceProfileSelectionRules, ProfileScopedRuleCollections[8], rules, errors);
        ValidateProfileScopedRules(rules.HostStatusSelectionRules, ProfileScopedRuleCollections[9], rules, errors);
        ValidateProfileScopedRules(rules.MaintenanceSelectionRules, ProfileScopedRuleCollections[10], rules, errors);
        ValidateProfileScopedRules(rules.TlsPskSelectionRules, ProfileScopedRuleCollections[11], rules, errors);
        ValidateProfileScopedRules(rules.ValueMapSelectionRules, ProfileScopedRuleCollections[12], rules, errors);
    }

    private static void ValidateProfileScopedRules(
        IEnumerable<SelectionRule> selectionRules,
        string collection,
        ConversionRulesDocument rules,
        List<string> errors)
    {
        var index = 0;
        foreach (var rule in selectionRules)
        {
            ValidateProfileScopedRule(rule, $"{collection}[{index}]", rules, errors);
            index++;
        }
    }

    private static void ValidateProfileScopedRule(
        SelectionRule rule,
        string path,
        ConversionRulesDocument rules,
        List<string> errors)
    {
        if (!ProfileScopedRulePolicy.TryGetKnownProfileName(rule, rules, out var profileName, out _))
        {
            return;
        }
        var profile = rules.HostProfiles.First(item => string.Equals(item.Name, profileName, StringComparison.OrdinalIgnoreCase));
        ValidateProfileFields(rule.When.Expression, profile, path, rules, errors, rule);
    }

    private static void ValidateProfileFields(
        ConditionExpression expression,
        HostProfileRule profile,
        string path,
        ConversionRulesDocument rules,
        List<string> errors,
        SelectionRule? selection = null)
    {
        var dependencies = ConditionEvaluator.Dependencies(expression).ToHashSet(StringComparer.Ordinal);
        foreach (var dependency in dependencies)
        {
            if (!dependency.Equals("Code", StringComparison.OrdinalIgnoreCase) && !rules.Source.Fields.ContainsKey(dependency))
                errors.Add($"{path} references unknown source field '{dependency}' in a substitution.");
        }
        var fields = new HashSet<string>(dependencies);
        fields.UnionWith(CollectConditionFields(expression));
        if (selection is not null)
        {
            foreach (var field in fields.Where(field => SameField(field, "className") || SameField(field, "outputProfile")))
                errors.Add($"{path} cannot use '{field}' when scoped to hostProfile; derive the class from the profile.");
            if (!string.IsNullOrWhiteSpace(selection.ValueField)) fields.Add(selection.ValueField);
        }

        var profileClasses = CollectRequiredClassValues(profile.When.Expression)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToArray();
        if (selection is not null && profileClasses.Length != 1)
        {
            errors.Add($"{path}.when.expression cannot derive exactly one CMDBuild class from hostProfile '{profile.Name}'.");
            return;
        }

        foreach (var field in fields)
        {
            var dependency = dependencies.Contains(field);
            if (!dependency && (SameField(field, "eventType") || SameField(field, "hostProfile")
                || SameField(field, "className") || SameField(field, "outputProfile")))
                continue;

            var sourceField = rules.Source.Fields.GetValueOrDefault(field);
            if (sourceField is null && !dependency)
                sourceField = rules.Source.Fields.FirstOrDefault(item => SameField(item.Key, field)).Value;
            var sourceClass = CmdbPathClassName(sourceField?.CmdbPath);
            if (string.IsNullOrWhiteSpace(sourceClass)) continue;
            if (profileClasses.Length != 1)
            {
                errors.Add($"{path}.when.expression cannot derive exactly one CMDBuild class from hostProfile '{profile.Name}'.");
                return;
            }
            if (!string.Equals(sourceClass, profileClasses[0], StringComparison.OrdinalIgnoreCase))
            {
                errors.Add($"{path} field '{field}' belongs to CMDBuild class '{sourceClass}', not hostProfile '{profile.Name}' class '{profileClasses[0]}'.");
            }
        }
    }

    private static IEnumerable<string> CollectConditionFields(ConditionExpression expression)
    {
        var operation = expression.Operator.Trim().ToLowerInvariant();
        if (operation is "all" or "any" or "not")
        {
            return expression.Items.SelectMany(CollectConditionFields);
        }

        return operation == "always" || string.IsNullOrWhiteSpace(expression.Field)
            ? []
            : [expression.Field];
    }

    private static IEnumerable<string> CollectRequiredEqualsValues(ConditionExpression expression, string fieldName)
    {
        var operation = expression.Operator.Trim().ToLowerInvariant();
        if (operation == "all")
        {
            return expression.Items.SelectMany(item => CollectRequiredEqualsValues(item, fieldName));
        }

        return operation == "equals"
            && SameField(expression.Field, fieldName)
            && !string.IsNullOrWhiteSpace(expression.Value)
            ? [expression.Value]
            : [];
    }

    private static IEnumerable<string> CollectRequiredProfileValues(ConditionExpression expression, string fieldName)
    {
        var operation = expression.Operator.Trim().ToLowerInvariant();
        if (operation == "all")
        {
            return expression.Items.SelectMany(item => CollectRequiredProfileValues(item, fieldName));
        }
        if (!SameField(expression.Field, fieldName))
        {
            return [];
        }
        if (operation == "equals" && !string.IsNullOrWhiteSpace(expression.Value))
        {
            return [expression.Value];
        }
        if (operation == "regex" && TryGetRegexLiteral(expression.Pattern, out var value))
        {
            return [value];
        }

        return [];
    }

    private static IEnumerable<string> CollectRequiredClassValues(ConditionExpression expression)
    {
        var operation = expression.Operator.Trim().ToLowerInvariant();
        if (operation == "all")
        {
            return expression.Items.SelectMany(CollectRequiredClassValues);
        }

        if (!SameField(expression.Field, "className"))
        {
            return [];
        }
        if (operation == "equals" && !string.IsNullOrWhiteSpace(expression.Value))
        {
            return [expression.Value];
        }
        if (operation == "regex" && TryGetRegexLiteral(expression.Pattern, out var value))
        {
            return [value];
        }

        return [];
    }

    private static bool TryGetRegexLiteral(string pattern, out string value)
    {
        value = (pattern ?? string.Empty).Replace("(?i)", string.Empty, StringComparison.Ordinal).Trim();
        if (value.StartsWith('^') && value.EndsWith('$'))
        {
            value = value[1..^1];
        }
        if (string.IsNullOrWhiteSpace(value) || value.IndexOfAny(['[', ']', '(', ')', '{', '}', '|', '*', '+', '?']) >= 0)
        {
            value = string.Empty;
            return false;
        }

        value = value.Replace("\\", string.Empty, StringComparison.Ordinal).Trim();
        return !string.IsNullOrWhiteSpace(value);
    }

    private static string CmdbPathClassName(string? cmdbPath)
    {
        return cmdbPath?.Split('.', 2)[0].Trim() ?? string.Empty;
    }

    private static bool SameField(string? left, string? right)
    {
        return string.Equals(
            new string((left ?? string.Empty).Where(char.IsLetterOrDigit).ToArray()),
            new string((right ?? string.Empty).Where(char.IsLetterOrDigit).ToArray()),
            StringComparison.OrdinalIgnoreCase);
    }

    private static void ValidateExpression(ConditionExpression expression, string path, List<string> errors)
    {
        var operation = expression.Operator.Trim().ToLowerInvariant();
        if (operation is "all" or "any")
        {
            if (expression.Items.Length == 0)
            {
                errors.Add($"{path}.items must contain at least one condition.");
            }

            for (var index = 0; index < expression.Items.Length; index++)
            {
                ValidateExpression(expression.Items[index], $"{path}.items[{index}]", errors);
            }

            return;
        }

        if (operation == "not")
        {
            if (expression.Items.Length != 1)
            {
                errors.Add($"{path}.items must contain exactly one condition for operator 'not'.");
            }

            for (var index = 0; index < expression.Items.Length; index++)
            {
                ValidateExpression(expression.Items[index], $"{path}.items[{index}]", errors);
            }

            return;
        }

        if (operation == "always")
        {
            return;
        }

        if (!IPv4Set.Supports(operation) && operation is not ("equals" or "notequals" or "regex" or "notregex" or "exists" or "empty"))
        {
            errors.Add($"{path}.operator '{expression.Operator}' is unsupported.");
            return;
        }

        if (string.IsNullOrWhiteSpace(expression.Field))
        {
            errors.Add($"{path}.field is required for operator '{expression.Operator}'.");
        }

        var template = ConditionEvaluator.Template(expression, operation);
        if (template.Contains("${", StringComparison.Ordinal) ||
            (ConditionEvaluator.Dependencies(expression).Any() && expression.Field?.ToLowerInvariant() is "hostprofile" or "classname" or "outputprofile"))
            errors.Add($"{path} contains an invalid attribute substitution.");
        if (IPv4Set.Supports(operation) && (expression.Value?.Contains('#') == true || !IPv4Set.ValidTemplate(template)))
            errors.Add($"{path}.value is not a valid IPv4 set.");

        if (operation is "equals" or "notequals")
        {
            if (string.IsNullOrWhiteSpace(expression.Value))
            {
                errors.Add($"{path}.value is required for operator '{expression.Operator}'. Use 'empty' for blank values.");
            }
        }

        if (operation is "regex" or "notregex")
        {
            if (string.IsNullOrWhiteSpace(expression.Pattern))
            {
                errors.Add($"{path}.pattern is required for operator '{expression.Operator}'.");
            }
            else if (expression.Pattern.Contains("${", StringComparison.Ordinal)
                && ConditionEvaluator.UnsafeRegexSubstitution(expression.Pattern))
            {
                errors.Add($"{path}.pattern cannot substitute attributes inside a character class or escape sequence.");
            }
            else
            {
                try
                {
                    _ = new System.Text.RegularExpressions.Regex(template, System.Text.RegularExpressions.RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(500));
                }
                catch (ArgumentException ex)
                {
                    errors.Add($"{path}.pattern is invalid: {ex.Message}");
                }
            }
        }
    }
}
