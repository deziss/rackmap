import type { ReportDefinitionDto } from "@inv/shared";

/**
 * What an audit row says about a report definition (T2-5).
 *
 * The recipient list IS in here, deliberately: an audit of a report feature is
 * worth nothing unless it answers "who configured fleet data to be mailed to
 * that address, and when". Recipients are operator-entered addresses, not
 * credentials; nothing secret-bearing is in a definition (scope, cron, formats),
 * so the whole DTO is safe to record — unlike an alert channel, whose webhook URL
 * and signing secret are excluded from its own audit view.
 */
export function definitionView(dto: ReportDefinitionDto): Record<string, unknown> {
  return {
    name: dto.name,
    kind: dto.kind,
    recipients: dto.recipients,
    formats: dto.formats,
    schedule: dto.schedule,
    timezone: dto.timezone,
    active: dto.active,
    scope: dto.scope,
  };
}
