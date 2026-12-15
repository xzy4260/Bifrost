import i18n from "@/lib/i18n";
import {
	DEFAULT_STICKY_HEADER,
	DEFAULT_STICKY_TTL_SECONDS,
	MAX_MEMBER_WEIGHT,
	MAX_STICKY_TTL_SECONDS,
	MIN_MEMBER_WEIGHT,
	MIN_STICKY_TTL_SECONDS,
	RoutingGroup,
	RoutingGroupPayload,
	RoutingStrategy,
} from "@/lib/types/routing";

/** Editable row of the members editor. `key` keeps React identity across reorders. */
export interface MemberDraft {
	key: string;
	provider: string;
	model: string;
	weight: number;
	enabled: boolean;
	/** Selected provider key IDs; empty means every key of the provider. */
	keyIds: string[];
}

export interface GroupDraft {
	name: string;
	modelName: string;
	description: string;
	strategy: RoutingStrategy;
	stickyEnabled: boolean;
	stickyTtlSeconds: number;
	stickyHeader: string;
	stickyFingerprint: boolean;
	enabled: boolean;
	/** Context window for the virtual model; empty means "not configured". */
	modelContext: string;
	/** Output ceiling for the virtual model; empty means "not configured". */
	maxOutputTokens: string;
	members: MemberDraft[];
}

export interface MemberFieldErrors {
	provider?: string;
	model?: string;
	weight?: string;
}

export interface GroupDraftErrors {
	name?: string;
	modelName?: string;
	stickyTtlSeconds?: string;
	modelContext?: string;
	maxOutputTokens?: string;
	members?: string;
	memberErrors: Record<string, MemberFieldErrors>;
}

export function createMemberDraft(key: string): MemberDraft {
	return { key, provider: "", model: "", weight: 1, enabled: true, keyIds: [] };
}

export function toGroupDraft(group?: RoutingGroup | null): GroupDraft {
	if (!group) {
		return {
			name: "",
			modelName: "",
			description: "",
			strategy: "ordered",
			stickyEnabled: true,
			stickyTtlSeconds: DEFAULT_STICKY_TTL_SECONDS,
			stickyHeader: DEFAULT_STICKY_HEADER,
			stickyFingerprint: false,
			enabled: true,
			modelContext: "",
			maxOutputTokens: "",
			members: [createMemberDraft("member-0")],
		};
	}
	const members = [...group.members]
		.sort((a, b) => a.position - b.position)
		.map((member, index) => ({
			key: `member-${index}`,
			provider: member.provider,
			model: member.model,
			weight: member.weight,
			enabled: member.enabled,
			keyIds: member.key_ids ?? [],
		}));
	return {
		name: group.name,
		modelName: group.model_name,
		description: group.description,
		strategy: group.strategy,
		stickyEnabled: group.sticky_enabled,
		stickyTtlSeconds: group.sticky_ttl_seconds,
		stickyHeader: group.sticky_header,
		stickyFingerprint: group.sticky_fingerprint,
		enabled: group.enabled,
		modelContext: group.model_context != null ? String(group.model_context) : "",
		maxOutputTokens: group.max_output_tokens != null ? String(group.max_output_tokens) : "",
		members: members.length > 0 ? members : [createMemberDraft("member-0")],
	};
}

/** The server treats (provider, model) as case-insensitive on the provider side. */
function memberKey(provider: string, model: string): string {
	return `${provider.trim().toLowerCase()}|${model.trim()}`;
}

export function isDuplicateMember(members: MemberDraft[], provider: string, model: string, ignoreKey?: string): boolean {
	if (!provider.trim() || !model.trim()) return false;
	const key = memberKey(provider, model);
	return members.some((member) => member.key !== ignoreKey && memberKey(member.provider, member.model) === key);
}

/** Moves a member one slot up or down; positions are derived from the array order. */
export function moveMember(members: MemberDraft[], from: number, to: number): MemberDraft[] {
	if (to < 0 || to >= members.length || from < 0 || from >= members.length) return members;
	const next = [...members];
	const [moved] = next.splice(from, 1);
	next.splice(to, 0, moved);
	return next;
}

function clampTtl(value: number): number {
	if (!Number.isFinite(value)) return DEFAULT_STICKY_TTL_SECONDS;
	return Math.min(MAX_STICKY_TTL_SECONDS, Math.max(MIN_STICKY_TTL_SECONDS, Math.round(value)));
}

/** An empty field means "not configured", which the server stores as null. */
function parseOptionalTokenCount(value: string): number | null {
	const trimmed = value.trim();
	if (trimmed === "") return null;
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed <= 0) return null;
	return Math.round(parsed);
}

/** Positions are always recomputed from the editor order. */
export function buildGroupPayload(draft: GroupDraft): RoutingGroupPayload {
	return {
		name: draft.name.trim(),
		model_name: draft.modelName.trim(),
		description: draft.description.trim(),
		strategy: draft.strategy,
		sticky_enabled: draft.stickyEnabled,
		sticky_ttl_seconds: clampTtl(draft.stickyTtlSeconds),
		sticky_header: draft.stickyHeader.trim() || DEFAULT_STICKY_HEADER,
		// Without a header there is nothing to fingerprint a session from.
		sticky_fingerprint: draft.stickyHeader.trim() ? draft.stickyFingerprint : false,
		enabled: draft.enabled,
		model_context: parseOptionalTokenCount(draft.modelContext),
		max_output_tokens: parseOptionalTokenCount(draft.maxOutputTokens),
		members: draft.members.map((member, index) => ({
			provider: member.provider.trim(),
			model: member.model.trim(),
			weight: member.weight,
			position: index + 1,
			enabled: member.enabled,
			key_ids: member.keyIds,
		})),
	};
}

export function validateGroupDraft(draft: GroupDraft, availability: { taken: boolean; reason?: string }): GroupDraftErrors {
	const errors: GroupDraftErrors = { memberErrors: {} };

	if (!draft.name.trim()) errors.name = i18n.t("routingEngine.validation.nameRequired", { ns: "models" });

	const modelName = draft.modelName.trim();
	if (!modelName) {
		errors.modelName = i18n.t("routingEngine.validation.modelNameRequired", { ns: "models" });
	} else if (availability.taken) {
		errors.modelName = availability.reason
			? i18n.t("routingEngine.validation.modelNameTakenReason", { ns: "models", reason: availability.reason })
			: i18n.t("routingEngine.validation.modelNameTaken", { ns: "models" });
	}

	const ttl = Number(draft.stickyTtlSeconds);
	if (!Number.isFinite(ttl) || ttl < MIN_STICKY_TTL_SECONDS || ttl > MAX_STICKY_TTL_SECONDS) {
		errors.stickyTtlSeconds = i18n.t("routingEngine.validation.ttlRange", {
			ns: "models",
			min: MIN_STICKY_TTL_SECONDS,
			max: MAX_STICKY_TTL_SECONDS,
		});
	}

	const modelContext = draft.modelContext.trim();
	if (modelContext !== "" && (!Number.isFinite(Number(modelContext)) || Number(modelContext) <= 0)) {
		errors.modelContext = i18n.t("routingEngine.validation.modelContextInvalid", { ns: "models" });
	}

	const maxOutputTokens = draft.maxOutputTokens.trim();
	if (maxOutputTokens !== "" && (!Number.isFinite(Number(maxOutputTokens)) || Number(maxOutputTokens) <= 0)) {
		errors.maxOutputTokens = i18n.t("routingEngine.validation.maxOutputTokensInvalid", { ns: "models" });
	}

	if (draft.members.length === 0) {
		errors.members = i18n.t("routingEngine.validation.memberRequired", { ns: "models" });
	}

	draft.members.forEach((member) => {
		const fieldErrors: MemberFieldErrors = {};
		if (!member.provider.trim()) fieldErrors.provider = i18n.t("routingEngine.validation.memberProviderRequired", { ns: "models" });
		if (!member.model.trim()) fieldErrors.model = i18n.t("routingEngine.validation.memberModelRequired", { ns: "models" });
		if (!Number.isFinite(member.weight) || Math.round(member.weight * 10) / 10 !== member.weight || member.weight < MIN_MEMBER_WEIGHT || member.weight > MAX_MEMBER_WEIGHT) {
			fieldErrors.weight = i18n.t("routingEngine.validation.weightRange", {
				ns: "models",
				min: MIN_MEMBER_WEIGHT,
				max: MAX_MEMBER_WEIGHT,
			});
		} else if (isDuplicateMember(draft.members, member.provider, member.model, member.key)) {
			fieldErrors.model = i18n.t("routingEngine.validation.memberDuplicate", {
				ns: "models",
				provider: member.provider.trim(),
				model: member.model.trim(),
			});
		}
		if (fieldErrors.provider || fieldErrors.model || fieldErrors.weight) {
			errors.memberErrors[member.key] = fieldErrors;
		}
	});

	return errors;
}

export function hasGroupDraftErrors(errors: GroupDraftErrors): boolean {
	return (
		!!errors.name ||
		!!errors.modelName ||
		!!errors.stickyTtlSeconds ||
		!!errors.modelContext ||
		!!errors.maxOutputTokens ||
		!!errors.members ||
		Object.keys(errors.memberErrors).length > 0
	);
}
