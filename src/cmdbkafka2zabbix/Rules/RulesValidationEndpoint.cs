using System.Security.Cryptography;
using System.Text;
using CmdbKafka2Zabbix.Configuration;
using Microsoft.Extensions.Options;

namespace CmdbKafka2Zabbix.Rules;

public sealed class RulesValidationEndpoint
{
    public static async Task<IResult> HandleAsync(HttpContext context, IOptions<ServiceOptions> options,
        ILogger<RulesValidationEndpoint> logger, CancellationToken cancellationToken)
    {
        var token = options.Value.RulesReloadToken;
        if (string.IsNullOrWhiteSpace(token)) return Results.StatusCode(StatusCodes.Status503ServiceUnavailable);
        var request = context.Request;
        if (!RulesStatusEndpoint.IsBearerTokenValid(request, token)) return Results.Unauthorized();
        if (!request.HasJsonContentType()) return Results.StatusCode(StatusCodes.Status415UnsupportedMediaType);
        if (request.ContentLength is not long length) return Results.StatusCode(StatusCodes.Status411LengthRequired);
        if (length > 16 * 1024 * 1024) return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);

        var bytes = new byte[length];
        await request.Body.ReadExactlyAsync(bytes, cancellationToken);
        try
        {
            GitConversionRulesProvider.ParseAndValidate(new UTF8Encoding(false, true).GetString(bytes), "candidate", null);
            return Results.Ok(new { valid = true, contentSha256 = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant() });
        }
        catch (Exception ex) when (ex is RulesArtifactException or ArgumentException or InvalidOperationException
            or NullReferenceException or System.Text.Json.JsonException)
        {
            var stage = (ex as RulesArtifactException)?.Stage ?? "validate_schema";
            logger.LogWarning("Rejected rules candidate at {Stage}, exception type {ExceptionType}",
                stage, (ex.InnerException ?? ex).GetType().Name);
            return Results.UnprocessableEntity(new { valid = false, code = RulesArtifactFailureCodes.Invalid, stage });
        }
    }
}
