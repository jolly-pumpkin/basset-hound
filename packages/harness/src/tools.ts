// Tool naming. JobSpec.allowedTools holds Basset MCP tool names as the design writes them
// (`board.get_ticket`, `browser.navigate`, ...) plus harness built-ins (`Read`, `Bash`, ...).
// A name containing a dot is a Basset MCP tool; adapters translate it with wireToolName.
export { wireToolName } from '@basset/plugin-api';

export const BASSET_MCP_SERVER = 'basset';

export function isMcpTool(name: string): boolean {
  return name.includes('.');
}
