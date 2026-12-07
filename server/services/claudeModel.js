// The Claude model SessionPilot uses. Override with ANTHROPIC_MODEL.
// How long one Claude request may take before it is retried once and then given
// up. The SDK's own default is 10 minutes with two retries, which left a chat
// waiting half an hour when Claude never answered. Override with
// ANTHROPIC_TIMEOUT_SECONDS.
const timeoutSeconds = Number(process.env.ANTHROPIC_TIMEOUT_SECONDS);
const CLAUDE_CLIENT_OPTIONS = {
  timeout: (Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? timeoutSeconds : 150) * 1000,
  maxRetries: 1
};

module.exports = { CLAUDE_MODEL: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', CLAUDE_CLIENT_OPTIONS };
