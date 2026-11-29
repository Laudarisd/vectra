# Vectra Privacy Notes

Vectra is an AI developer agent with an optional private local mode. Local GGUF inference through
llama.cpp remains on the user's computer. When a user explicitly selects a cloud
provider, prompts and the context needed to fulfill the request are sent to that
provider according to the provider's own terms and privacy policy.

When the user selects **Continue with ChatGPT**, Vectra opens OpenAI's browser
authorization flow. The resulting access, refresh, and identity tokens are stored
in VS Code SecretStorage on the user's computer. Vectra uses them only for the
selected account's model catalog, eligible Responses API inference, refresh, and
sign-out. Responses requests disable provider-side response storage. This access
does not allow Vectra to read the user's ChatGPT conversations.

The VS Code extension stores configured provider credentials only on the user's
local computer. API keys use Vectra's owner-only local credential file; ChatGPT
OAuth tokens use VS Code SecretStorage. Vectra Web keeps cloud API keys in the browser session and sends
them only to its locally running Node server for the requested provider call.
Vectra does not operate a separate hosted key-storage service in this release.

Users should review workspace content before enabling access to sensitive files.
Vectra blocks common credential files by default in the VS Code extension.
