import { z } from 'zod';

export const PROTOCOL_VERSION = '1.0.0';
export const MAX_MESSAGE_BYTES = 1024 * 1024; // 1 MiB
export const MAX_ROOM_MEMBERS = 10;

export const RoundStateSchema = z.enum([
  'LOBBY',
  'COLLECTING',
  'LOCKED',
  'GENERATING',
  'COMMITTING',
  'PAUSED',
  'FAILED',
  'CLOSED',
]);
export type RoundState = z.infer<typeof RoundStateSchema>;

export const ApiModeSchema = z.enum(['host', 'assigned', 'round_robin']);
export type ApiMode = z.infer<typeof ApiModeSchema>;

export const TurnModeSchema = z.enum(['all', 'ai_directed']);
export type TurnMode = z.infer<typeof TurnModeSchema>;

export const MemberRoleSchema = z.enum(['host', 'player']);
export type MemberRole = z.infer<typeof MemberRoleSchema>;

export const ErrorCodeSchema = z.enum([
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'ROOM_NOT_FOUND',
  'ROOM_FULL',
  'ROOM_LOCKED',
  'INVALID_PASSWORD',
  'INVALID_STATE',
  'STALE_REVISION',
  'LEASE_EXPIRED',
  'NOT_ELIGIBLE',
  'NO_AVAILABLE_EXECUTOR',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const PersonaSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(4000).default(''),
  avatarUrl: z.string().max(512).optional(),
  avatarAssetId: z.string().max(128).optional(),
});
export type Persona = z.infer<typeof PersonaSchema>;

export const ApiCapabilitySchema = z.object({
  optIn: z.boolean().default(false),
  contextHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  providerLabel: z.string().max(80).optional(),
  modelLabel: z.string().max(120).optional(),
});
export type ApiCapability = z.infer<typeof ApiCapabilitySchema>;

export const ClientCapabilitiesSchema = z.object({
  stVersion: z.string().max(64).optional(),
  tavernHelperVersion: z.string().max(64).optional(),
  mvuVersion: z.string().max(64).optional(),
  mvuMode: z.enum(['none', 'mvu', 'mvu-zod']).default('none'),
});
export type ClientCapabilities = z.infer<typeof ClientCapabilitiesSchema>;

export const MemberSchema = z.object({
  memberId: z.string(),
  displayName: z.string().min(1).max(60),
  role: MemberRoleSchema,
  storyBundleHash: ApiCapabilitySchema.shape.contextHash,
  connected: z.boolean(),
  sceneId: z.string(),
  persona: PersonaSchema,
  api: ApiCapabilitySchema,
  capabilities: ClientCapabilitiesSchema.optional(),
  joinedAt: z.number(),
});
export type Member = z.infer<typeof MemberSchema>;

export const SceneSchema = z.object({
  sceneId: z.string(),
  name: z.string().min(1).max(80),
  description: z.string().max(2000).default(''),
  createdAt: z.number(),
});
export type Scene = z.infer<typeof SceneSchema>;

export const SubmittedActionSchema = z.object({
  memberId: z.string(),
  sceneId: z.string(),
  status: z.enum(['pending', 'submitted', 'passed']),
  content: z.string().max(16000),
  updatedAt: z.number(),
});
export type SubmittedAction = z.infer<typeof SubmittedActionSchema>;

export const VariableSnapshotSchema = z.object({
  revision: z.number().int().nonnegative(),
  roundId: z.number().int().nonnegative(),
  mvuMode: z.enum(['none', 'mvu', 'mvu-zod']).default('none'),
  schemaVersion: z.string().optional(),
  initialized: z.boolean().default(true),
  hash: z.string(),
  data: z.record(z.unknown()),
});
export type VariableSnapshot = z.infer<typeof VariableSnapshotSchema>;

export const ChatMessageRecordSchema = z.object({
  messageId: z.string(),
  seq: z.number().int().nonnegative(),
  roundId: z.number().int().nonnegative(),
  sceneId: z.string(),
  role: z.enum(['user', 'assistant', 'system']),
  authorMemberId: z.string().optional(),
  authorLabel: z.string(),
  content: z.string(),
  createdAt: z.number(),
  extra: z.record(z.unknown()).optional(),
  variables: VariableSnapshotSchema.optional(),
});
export type ChatMessageRecord = z.infer<typeof ChatMessageRecordSchema>;

export const OocMessageRecordSchema = z.object({
  oocId: z.string(),
  seq: z.number().int().nonnegative(),
  memberId: z.string(),
  authorLabel: z.string(),
  content: z.string().min(1).max(4000),
  createdAt: z.number(),
});
export type OocMessageRecord = z.infer<typeof OocMessageRecordSchema>;

const ContextHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const ConfigRevisionSchema = z.object({
  configRevision: z.number().int().nonnegative(),
  apiMode: ApiModeSchema,
  assignedExecutorId: z.string().nullable(),
  turnOrder: z.array(z.string()),
  turnMode: TurnModeSchema.default('all'),
  roundTimeoutSec: z.number().int().min(0).max(3600).default(0),
  hostGraceSec: z.number().int().min(10).max(1800).default(120),
  allowSceneSplit: z.boolean().default(true),
  storyBundleHash: ContextHashSchema.optional(),
  storyConfig: z
    .object({
      characterName: z.string().max(120).optional(),
      contextHash: ContextHashSchema.optional(),
      contextHashes: z.object({ card: ContextHashSchema, lore: ContextHashSchema, regex: ContextHashSchema, preset: ContextHashSchema }).optional(),
      mvuMode: z.enum(['none', 'mvu', 'mvu-zod']).optional(),
      worldInfoSummary: z.string().max(16000).optional(),
      presetSummary: z.string().max(8000).optional(),
    })
    .optional(),
});
export type ConfigRevision = z.infer<typeof ConfigRevisionSchema>;

const BundleStoryConfigSchema = ConfigRevisionSchema.shape.storyConfig.unwrap();
export const StoryBundleSchema = z.object({
  formatVersion: z.literal(1),
  storyConfig: BundleStoryConfigSchema.extend({
    characterName: z.string().min(1).max(120),
    contextHash: ContextHashSchema,
    contextHashes: BundleStoryConfigSchema.shape.contextHashes.unwrap(),
    mvuMode: z.enum(['none', 'mvu', 'mvu-zod']),
  }),
  card: z.object({
    name: z.string().min(1).max(120),
    description: z.string().optional(),
    personality: z.string().optional(),
    scenario: z.string().optional(),
    first_mes: z.string().optional(),
    mes_example: z.string().optional(),
    system_prompt: z.string().optional(),
    post_history_instructions: z.string().optional(),
    depthPrompt: z.object({ prompt: z.string().optional(), depth: z.number().optional(), role: z.string().optional() }).optional(),
  }),
  book: z.object({
    name: z.string().min(1).max(180),
    entries: z.record(z.record(z.unknown())),
  }).nullable(),
  regex: z.array(z.object({
    scriptName: z.string(),
    findRegex: z.string(),
    replaceString: z.string(),
    trimStrings: z.array(z.string()).optional(),
    placement: z.array(z.number()).optional(),
    runOnEdit: z.boolean().optional(),
    substituteRegex: z.number().optional(),
    minDepth: z.number().nullable().optional(),
    maxDepth: z.number().nullable().optional(),
    promptOnly: z.boolean().optional(),
  })).max(512),
  preset: z.object({
    prompts: z.array(z.record(z.unknown())).optional(),
    prompt_order: z.array(z.record(z.unknown())).optional(),
    names_behavior: z.number().optional(),
    squash_system_messages: z.boolean().optional(),
    continue_prefill: z.boolean().optional(),
    send_if_empty: z.string().optional(),
    temp_openai: z.number().optional(),
    top_p_openai: z.number().optional(),
    freq_pen_openai: z.number().optional(),
    pres_pen_openai: z.number().optional(),
    openai_max_tokens: z.number().optional(),
    openai_max_context: z.number().optional(),
  }),
});

export const MAX_STORY_BUNDLE_BYTES = 4 * 1024 * 1024;

export const RoundSnapshotSchema = z.object({
  roundId: z.number().int().nonnegative(),
  state: RoundStateSchema,
  revision: z.number().int().nonnegative(),
  eligibleMemberIds: z.array(z.string()),
  actions: z.record(SubmittedActionSchema),
  generationId: z.string().nullable(),
  executorMemberId: z.string().nullable(),
  deadlineAt: z.number().nullable().optional(),
  pauseAfterGeneration: z.boolean().optional(),
  expectedNextMemberIds: z.array(z.string()).optional(),
  lastError: z.string().nullable().optional(),
});
export type RoundSnapshot = z.infer<typeof RoundSnapshotSchema>;

export const RoomSnapshotSchema = z.object({
  roomId: z.string(),
  name: z.string(),
  locked: z.boolean(),
  parked: z.boolean().optional(),
  inviteCode: z.string().optional(),
  hostMemberId: z.string(),
  hostDisconnectedAt: z.number().nullable().optional(),
  hostGraceDeadlineAt: z.number().nullable().optional(),
  seq: z.number().int().nonnegative(),
  members: z.array(MemberSchema),
  scenes: z.array(SceneSchema),
  mergedScenes: z.array(SceneSchema.extend({ mergedInto: z.string() })).default([]),
  sceneMoveRequests: z.record(z.string()).default({}),
  round: RoundSnapshotSchema,
  config: ConfigRevisionSchema,
  messages: z.array(ChatMessageRecordSchema),
  oocMessages: z.array(OocMessageRecordSchema).default([]),
  latestVariables: VariableSnapshotSchema.nullable(),
});
export type RoomSnapshot = z.infer<typeof RoomSnapshotSchema>;

// Client -> Server Payloads
export const RoomCreatePayloadSchema = z.object({
  roomName: z.string().min(1).max(80).default('联机冒险房间'),
  displayName: z.string().min(1).max(60),
  persona: PersonaSchema,
  password: z.string().max(128).optional(),
  api: ApiCapabilitySchema.optional(),
  capabilities: ClientCapabilitiesSchema.optional(),
});

export const RoomJoinPayloadSchema = z.object({
  inviteCode: z.string().min(4).max(64),
  password: z.string().max(128).optional(),
  displayName: z.string().min(1).max(60),
  persona: PersonaSchema,
  api: ApiCapabilitySchema.optional(),
  capabilities: ClientCapabilitiesSchema.optional(),
});

export const RoomResumePayloadSchema = z.object({
  sessionToken: z.string().min(16),
  lastAckSeq: z.number().int().nonnegative().default(0),
});

export const MemberUpdatePayloadSchema = z.object({
  displayName: z.string().min(1).max(60).optional(),
  persona: PersonaSchema.optional(),
  api: ApiCapabilitySchema.optional(),
  storyBundleHash: ContextHashSchema.nullable().optional(),
});

export const RoundSubmitPayloadSchema = z.object({
  roundId: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  content: z.string().trim().min(1).max(16000),
});

export const RoundRevisionPayloadSchema = z.object({
  roundId: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
});

export const RoundForcePassPayloadSchema = z.object({
  roundId: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  targetMemberId: z.string().min(1),
});

export const OocSendPayloadSchema = z.object({
  content: z.string().trim().min(1).max(4000),
});

export const ConfigUpdatePayloadSchema = z.object({
  apiMode: ApiModeSchema.optional(),
  assignedExecutorId: z.string().nullable().optional(),
  turnMode: TurnModeSchema.optional(),
  roundTimeoutSec: z.number().int().min(0).max(3600).optional(),
  hostGraceSec: z.number().int().min(10).max(1800).optional(),
  allowSceneSplit: z.boolean().optional(),
  storyConfig: ConfigRevisionSchema.shape.storyConfig.optional(),
});

export const SceneCreatePayloadSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(2000).optional(),
});

export const SceneMovePayloadSchema = z.object({
  memberId: z.string(),
  targetSceneId: z.string(),
});

export const SceneMergePayloadSchema = z.object({
  sourceSceneId: z.string(),
  targetSceneId: z.string(),
});

export const GenerationClaimPayloadSchema = z.object({
  roundId: z.number().int().nonnegative(),
  generationId: z.string(),
  leaseToken: z.string(),
});

export const GenerationResultPayloadSchema = z.object({
  roundId: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  generationId: z.string(),
  leaseToken: z.string(),
  fencingToken: z.number().int().nonnegative(),
  rawText: z.string().min(1).max(200000),
  publicContent: z.string().max(200000).optional(),
  sceneOutputs: z.record(z.string()).optional(),
  nextTurnMemberIds: z.array(z.string()).max(MAX_ROOM_MEMBERS).optional(),
  variables: VariableSnapshotSchema.optional(),
});

export const GenerationFailPayloadSchema = z.object({
  roundId: z.number().int().nonnegative(),
  generationId: z.string(),
  leaseToken: z.string().optional(),
  reason: z.string().min(1).max(500),
});

export const ClientEnvelopeSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  type: z.string().min(1).max(64),
  roomId: z.string().optional(),
  requestId: z.string().min(1).max(128),
  payload: z.record(z.unknown()).default({}),
});
export type ClientEnvelope = z.infer<typeof ClientEnvelopeSchema>;

export interface ServerEnvelope<T = unknown> {
  protocolVersion: typeof PROTOCOL_VERSION;
  type: string;
  roomId: string;
  requestId?: string;
  seq: number;
  revision: number;
  eventId: string;
  payload: T;
}

export function formatCombinedPlayerActions(
  entries: Array<{ displayName: string; characterName: string; sceneName?: string; content: string; passed?: boolean }>,
  includeSceneHeader = false,
): string {
  return entries
    .map((entry) => {
      const header = includeSceneHeader && entry.sceneName
        ? `【${entry.displayName} / ${entry.characterName} @ ${entry.sceneName}】`
        : `【${entry.displayName} / ${entry.characterName}】`;
      return entry.passed ? `${header}（本轮跳过）` : `${header}${entry.content}`;
    })
    .join('\n');
}

export interface ParsedStructuredGeneration {
  matched: boolean;
  publicContent: string;
  sceneOutputs: Record<string, string>;
  nextTurnMemberIds: string[];
}

function tryParseLooseJson(raw: string): Record<string, unknown> | null {
  const input = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const repaired = input.replace(/[“”]/g, '"').replace(/，\s*(?=")/g, ',').replace(/,\s*([}\]])/g, '$1');
  for (const candidate of [input, repaired]) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // The model may return plain prose or use loose JSON punctuation.
    }
  }
  return null;
}

export function parseStructuredGenerationOutput(
  rawText: string,
  validSceneIds: string[] = [],
  validMemberIds: string[] = [],
): ParsedStructuredGeneration {
  const safeRaw = String(rawText ?? '').trim();
  if (!safeRaw) {
    return { matched: false, publicContent: '', sceneOutputs: {}, nextTurnMemberIds: [] };
  }

  let candidateJson: Record<string, unknown> | null = null;
  const tagMatch = safeRaw.match(/<stmp_output>([\s\S]*?)<\/stmp_output>/i);
  if (tagMatch?.[1]) {
    candidateJson = tryParseLooseJson(tagMatch[1]);
  }
  if (!candidateJson) {
    const fenceMatch = safeRaw.match(/```json\s*([\s\S]*?)```/i);
    if (fenceMatch?.[1]) {
      candidateJson = tryParseLooseJson(fenceMatch[1]);
    }
  }
  if (!candidateJson && safeRaw.startsWith('{') && safeRaw.endsWith('}')) {
    candidateJson = tryParseLooseJson(safeRaw);
  }

  if (!candidateJson) {
    const nextTurnTag = safeRaw.match(/\[NEXT_TURN:\s*([a-zA-Z0-9_,-]+)\]/i);
    const strippedText = nextTurnTag
      ? safeRaw.replace(/\[NEXT_TURN:\s*[a-zA-Z0-9_,-]+\]/i, '').trim()
      : safeRaw;
    const nextIds = nextTurnTag?.[1]
      ? nextTurnTag[1]
          .split(',')
          .map((s) => s.trim())
          .filter((id) => id && (validMemberIds.length === 0 || validMemberIds.includes(id)))
      : [];
    return {
      matched: Boolean(nextTurnTag),
      publicContent: strippedText,
      sceneOutputs: {},
      nextTurnMemberIds: nextIds,
    };
  }

  const publicContent =
    typeof candidateJson.publicContent === 'string'
      ? candidateJson.publicContent.trim()
      : typeof candidateJson.content === 'string'
        ? candidateJson.content.trim()
        : '';

  const sceneOutputs: Record<string, string> = {};
  const rawScenes = candidateJson.sceneOutputs ?? candidateJson.scenes;
  if (rawScenes && typeof rawScenes === 'object' && !Array.isArray(rawScenes)) {
    for (const [sceneId, text] of Object.entries(rawScenes as Record<string, unknown>)) {
      if (typeof text !== 'string' || !text.trim() || ['__proto__', 'constructor', 'prototype'].includes(sceneId)) continue;
      if (validSceneIds.length > 0 && !validSceneIds.includes(sceneId)) continue;
      sceneOutputs[sceneId] = text.trim();
    }
  }

  const nextRaw = candidateJson.nextTurnMemberIds ?? candidateJson.nextTurn;
  const nextTurnMemberIds: string[] = [];
  if (Array.isArray(nextRaw)) {
    for (const item of nextRaw) {
      const id = typeof item === 'string' ? item.trim() : '';
      if (!id) continue;
      if (validMemberIds.length > 0 && !validMemberIds.includes(id)) continue;
      if (!nextTurnMemberIds.includes(id)) nextTurnMemberIds.push(id);
    }
  } else if (typeof nextRaw === 'string' && nextRaw.toUpperCase() !== 'ALL') {
    for (const part of nextRaw.split(',')) {
      const id = part.trim();
      if (!id) continue;
      if (validMemberIds.length > 0 && !validMemberIds.includes(id)) continue;
      if (!nextTurnMemberIds.includes(id)) nextTurnMemberIds.push(id);
    }
  }

  return {
    matched: true,
    publicContent: publicContent || (Object.keys(sceneOutputs).length ? '' : safeRaw),
    sceneOutputs,
    nextTurnMemberIds,
  };
}
