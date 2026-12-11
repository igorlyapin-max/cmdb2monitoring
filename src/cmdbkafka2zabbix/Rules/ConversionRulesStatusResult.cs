namespace CmdbKafka2Zabbix.Rules;

public sealed record ConversionRulesStatusResult(
    string RuleName,
    string SchemaVersion,
    string RulesVersion,
    string ContentSha256,
    string Location,
    string? Version,
    string RepositoryPath,
    string RepositoryUrl,
    bool ReadFromGit,
    bool PullOnStartup,
    bool PullOnReload,
    string TemplateEngine,
    string TemplateName,
    string TrustedArtifactPath,
    bool RequireTrustedArtifactInProduction,
    DateTimeOffset? LastWriteTime,
    DateTimeOffset CheckedAt,
    IReadOnlyList<RulesReachabilityIssue>? ReachabilityIssues = null);

public sealed record RulesReachabilityIssue(string Collection, int Index, string Reason);
