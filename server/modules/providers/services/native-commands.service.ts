import { listClaudeNativeCommands } from '@/modules/providers/list/claude/claude-native-commands.provider.js';
import type { LLMProvider, ProviderNativeCommand } from '@/shared/types.js';

/**
 * Used by the provider routes to answer `GET /api/providers/:provider/native-commands`
 * for the composer's `/` menu. Only Claude reports its own commands; every
 * other provider has none to offer, so it gets an empty list.
 */
export const providerNativeCommandsService = {
  async listNativeCommands(provider: LLMProvider): Promise<ProviderNativeCommand[]> {
    if (provider !== 'claude') {
      return [];
    }
    return listClaudeNativeCommands();
  },
};
