import { useEffect, useMemo, useState } from 'react';

import { api } from '@/shared/api';
import type { LLMProvider, Project, SlashCommand } from '@/shared/types';

type ProviderSkill = {
  name: string;
  description?: string;
  command: string;
  scope: string;
  sourcePath?: string;
  pluginName?: string;
  pluginId?: string;
};

type ProviderSkillsResponse = {
  success?: boolean;
  data?: {
    skills?: ProviderSkill[];
  };
};

// One of the provider CLI's own commands as the server reports it: `name`
// without the leading slash.
type ProviderNativeCommand = {
  name: string;
  description?: string;
  argumentHint?: string;
  aliases?: string[];
};

type ProviderNativeCommandsResponse = {
  success?: boolean;
  data?: {
    commands?: ProviderNativeCommand[];
  };
};

type UseProjectSlashCommandsOptions = {
  // False while the consumer is not showing the list: the fetch is skipped
  // (and the previous list kept) until it becomes true again.
  enabled?: boolean;
};

type UseProjectSlashCommandsResult = {
  commands: SlashCommand[];
  isLoading: boolean;
  error: boolean;
};

const dedupeProviderSkills = (skills: ProviderSkill[]): ProviderSkill[] => {
  const seenCommands = new Set<string>();

  return skills.filter((skill) => {
    // Multiple physical Claude plugin folders can expose the same invocation.
    // The slash menu should show each executable command only once.
    const key = skill.command;
    if (seenCommands.has(key)) {
      return false;
    }

    seenCommands.add(key);
    return true;
  });
};

const mapSkillToSlashCommand = (skill: ProviderSkill): SlashCommand => ({
  name: skill.command,
  description: skill.description,
  namespace: 'skill',
  path: skill.sourcePath,
  type: 'skill',
  metadata: {
    type: skill.scope,
    scope: skill.scope,
    sourcePath: skill.sourcePath,
    pluginName: skill.pluginName,
    pluginId: skill.pluginId,
    skillName: skill.name,
  },
});

// Sent to the provider as typed, so they insert into the composer like skills.
const mapNativeCommandToSlashCommand = (command: ProviderNativeCommand): SlashCommand => ({
  name: `/${command.name}`,
  description: command.description,
  namespace: 'native',
  type: 'native',
  metadata: {
    type: 'native',
    argumentHint: command.argumentHint,
    aliases: command.aliases,
  },
});

/**
 * Used by the chat module (composer `/` menu) and the quick-settings-panel
 * module (Commands tab) to load the slash commands — built-in, the provider
 * CLI's own, provider skills and custom — available to a project. Both
 * surfaces must offer the same list, so the fetch and mapping live here;
 * ordering and filtering stay with the consumer. Returns the list in built-in
 * → provider CLI → skills → custom order. A consumer that only shows the list
 * sometimes passes `enabled: false` meanwhile so project switches do not cost
 * a second round-trip; re-enabling refetches.
 */
export function useProjectSlashCommands(
  selectedProject: Project | null,
  provider: LLMProvider,
  { enabled = true }: UseProjectSlashCommandsOptions = {},
): UseProjectSlashCommandsResult {
  // The fetched list, kept in state because it arrives asynchronously after
  // the project or provider changes and every consumer derives its view from it.
  const [commands, setCommands] = useState<SlashCommand[]>([]);
  // Distinguishes "no commands yet" from "no commands at all" so a list can
  // show a loading state instead of an empty one while the request is in flight.
  const [isLoading, setIsLoading] = useState(false);
  // Set when the request failed so a list can explain the emptiness; cleared
  // on the next successful fetch.
  const [error, setError] = useState(false);
  // The provider CLI's own commands, fetched apart from the rest: the first
  // fetch after a server start can take seconds (the server starts the CLI to
  // ask it), and the other commands should not wait for it. They do not
  // depend on the project, so only a provider change refetches them. A failed
  // fetch leaves them out without marking the whole list as failed.
  const [nativeCommands, setNativeCommands] = useState<ProviderNativeCommand[]>([]);

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    let cancelled = false;
    const fetchNativeCommands = async () => {
      try {
        const response = await api.providers.nativeCommands(provider);
        const data = response.ok
          ? ((await response.json()) as ProviderNativeCommandsResponse)
          : null;
        if (!cancelled) {
          setNativeCommands(data?.data?.commands || []);
        }
      } catch {
        if (!cancelled) {
          setNativeCommands([]);
        }
      }
    };

    fetchNativeCommands();
    return () => {
      cancelled = true;
    };
  }, [enabled, provider]);

  const allCommands = useMemo(() => {
    // Without a project there is nothing to send a command to.
    if (nativeCommands.length === 0 || !selectedProject) {
      return commands;
    }
    // CloudCLI's own commands and skills keep their names: a native command
    // with the same name (Claude Code's /clear, /config, …) is left out, since
    // the composer would run CloudCLI's one anyway.
    const takenNames = new Set(commands.map((command) => command.name));
    const nativeSlashCommands = nativeCommands
      .map(mapNativeCommandToSlashCommand)
      .filter((command) => !takenNames.has(command.name));
    const builtInCount = commands.filter((command) => command.type === 'built-in').length;
    return [
      ...commands.slice(0, builtInCount),
      ...nativeSlashCommands,
      ...commands.slice(builtInCount),
    ];
  }, [commands, nativeCommands, selectedProject]);

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    let cancelled = false;

    const fetchCommands = async () => {
      if (!selectedProject) {
        setCommands([]);
        setIsLoading(false);
        setError(false);
        return;
      }

      setIsLoading(true);
      setError(false);

      try {
        const workspacePath = selectedProject.fullPath || selectedProject.path || '';
        const response = await api.commands.list(workspacePath || selectedProject.path);

        if (!response.ok) {
          throw new Error('Failed to fetch commands');
        }

        const data = await response.json();
        const skillsResponse = await api.providers.skills(provider, { workspacePath });
        const skillsData = skillsResponse.ok
          ? ((await skillsResponse.json()) as ProviderSkillsResponse)
          : null;
        const skillCommands = dedupeProviderSkills(skillsData?.data?.skills || [])
          .map(mapSkillToSlashCommand);
        const allCommands: SlashCommand[] = [
          ...((data.builtIn || []) as SlashCommand[]).map((command) => ({
            ...command,
            type: 'built-in',
          })),
          ...skillCommands,
          ...((data.custom || []) as SlashCommand[]).map((command) => ({
            ...command,
            type: 'custom',
          })),
        ];

        if (!cancelled) {
          setCommands(allCommands);
          setIsLoading(false);
        }
      } catch (fetchError) {
        console.error('Error fetching slash commands:', fetchError);
        if (!cancelled) {
          setCommands([]);
          setError(true);
          setIsLoading(false);
        }
      }
    };

    fetchCommands();
    return () => {
      cancelled = true;
    };
  }, [enabled, selectedProject, provider]);

  return { commands: allCommands, isLoading, error };
}
