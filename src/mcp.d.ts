export type McpToolDefinition = {
   name: string
   description: string
   inputSchema: Record<string, unknown>
}

export type McpRuntimeOptions = {
   dataDir?: string
   dryRunSpawns?: string[]
   restartOrca?: boolean
   skipRemoteDiscovery?: boolean
}

export function getMcpTools(): McpToolDefinition[]
export function executeMcpToolCall(
   name: string,
   rawArgs?: Record<string, unknown>,
   options?: McpRuntimeOptions
): Promise<unknown>
export function handleMcpMessage(
   msg: unknown,
   options?: McpRuntimeOptions
): Promise<Record<string, unknown> | null>
export function handleMcpLine(
   line: string,
   options?: McpRuntimeOptions
): Promise<Record<string, unknown> | null>
