import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useDebouncedValue } from "@/hooks/useDebounce";
import {
	getErrorMessage,
	useCreateRoutingGroupMutation,
	useGetModelDetailsQuery,
	useGetProviderKeysQuery,
	useGetProvidersQuery,
	useLazyCheckRoutingModelNameQuery,
	useUpdateRoutingGroupMutation,
} from "@/lib/store";
import {
	DEFAULT_STICKY_HEADER,
	MAX_MEMBER_WEIGHT,
	MAX_STICKY_TTL_SECONDS,
	MIN_MEMBER_WEIGHT,
	MIN_STICKY_TTL_SECONDS,
	ModelNameAvailability,
	ROUTING_GROUP_PROVIDER,
	RoutingGroup,
	RoutingStrategy,
	ROUTING_STRATEGIES,
	routingStrategyHint,
	routingStrategyLabel,
} from "@/lib/types/routing";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
	buildGroupPayload,
	createMemberDraft,
	GroupDraft,
	hasGroupDraftErrors,
	moveMember,
	toGroupDraft,
	validateGroupDraft,
} from "./routingGroups.utils";

interface RoutingGroupSheetProps {
	/** Present when editing, absent when creating. */
	group?: RoutingGroup | null;
	onClose: () => void;
}

export default function RoutingGroupSheet({ group, onClose }: RoutingGroupSheetProps) {
	const { t } = useTranslation("models");
	const isEditing = !!group;

	const [draft, setDraft] = useState<GroupDraft>(() => toGroupDraft(group));
	const [submitted, setSubmitted] = useState(false);
	const [availability, setAvailability] = useState<{ name: string; result: ModelNameAvailability } | null>(null);

	const memberKeyRef = useRef(draft.members.length);

	const [createGroup, { isLoading: isCreating }] = useCreateRoutingGroupMutation();
	const [updateGroup, { isLoading: isUpdating }] = useUpdateRoutingGroupMutation();
	const [checkModelName] = useLazyCheckRoutingModelNameQuery();
	const { data: providers } = useGetProvidersQuery();
	// Member provider/model are picked from the live catalog so a group can only
	// reference upstreams that actually exist. The details listing is used over
	// the plain one because it also carries each model's context window, which
	// seeds the group's default context value.
	const { data: modelsData } = useGetModelDetailsQuery({ unfiltered: true, limit: 5000 });
	const providerOptions = (providers ?? []).map((provider) => String(provider.name)).sort((a, b) => a.localeCompare(b));
	const modelsByProvider = new Map<string, string[]>();
	const modelContexts = new Map<string, number>();
	const modelOutputLimits = new Map<string, number>();
	for (const model of modelsData?.models ?? []) {
		// Routing groups appear in the catalog too; they are not upstreams, so a
		// member must never reference one.
		if (model.provider === ROUTING_GROUP_PROVIDER) continue;
		const names = modelsByProvider.get(model.provider) ?? [];
		names.push(model.name);
		modelsByProvider.set(model.provider, names);
		if (typeof model.context_length === "number" && model.context_length > 0) {
			modelContexts.set(`${model.provider}|${model.name}`, model.context_length);
		}
		if (typeof model.max_output_tokens === "number" && model.max_output_tokens > 0) {
			modelOutputLimits.set(`${model.provider}|${model.name}`, model.max_output_tokens);
		}
	}
	for (const names of modelsByProvider.values()) {
		names.sort((a, b) => a.localeCompare(b));
	}
	// The group can serve at most what its smallest member can hold, so that is
	// the default shown (greyed) while the field is left empty.
	const memberContexts = draft.members
		.map((member) => modelContexts.get(`${member.provider}|${member.model}`))
		.filter((value): value is number => typeof value === "number");
	const defaultModelContext = memberContexts.length > 0 ? Math.min(...memberContexts) : null;
	const memberOutputLimits = draft.members
		.map((member) => modelOutputLimits.get(`${member.provider}|${member.model}`))
		.filter((value): value is number => typeof value === "number");
	const defaultMaxOutputTokens = memberOutputLimits.length > 0 ? Math.min(...memberOutputLimits) : null;
	const isSaving = isCreating || isUpdating;

	const debouncedModelName = useDebouncedValue(draft.modelName.trim(), 350) as string;

	// Model names are unique across groups; the form asks the server once typing
	// settles so a duplicate is caught before save.
	useEffect(() => {
		const name = debouncedModelName;
		if (!name) {
			setAvailability(null);
			return;
		}
		if (isEditing && group && name.toLowerCase() === group.model_name.trim().toLowerCase()) {
			setAvailability({ name, result: { available: true, model_name: name } });
			return;
		}
		let cancelled = false;
		void (async () => {
			try {
				const result = await checkModelName({ model_name: name, exclude_group_id: group?.id }).unwrap();
				if (!cancelled) setAvailability({ name, result });
			} catch {
				if (!cancelled) setAvailability(null);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [debouncedModelName, checkModelName, isEditing, group]);

	// Only trust an answer that belongs to the name currently in the field.
	const currentAvailability = availability && availability.name === draft.modelName.trim() ? availability.result : null;
	const errors = validateGroupDraft(draft, {
		taken: currentAvailability ? !currentAvailability.available : false,
		reason: currentAvailability?.reason,
	});
	const showErrors = submitted;

	const update = (patch: Partial<GroupDraft>) => setDraft((current) => ({ ...current, ...patch }));

	const addMember = () => {
		const key = `member-${memberKeyRef.current}`;
		memberKeyRef.current += 1;
		setDraft((current) => ({ ...current, members: [...current.members, createMemberDraft(key)] }));
	};

	const addModelForProvider = (index: number) => {
		setDraft((current) => {
			const source = current.members[index];
			if (!source?.provider) return current;
			const key = `member-${memberKeyRef.current}`;
			memberKeyRef.current += 1;
			const next = [...current.members];
			next.splice(index + 1, 0, {
				...createMemberDraft(key),
				provider: source.provider,
				weight: source.weight,
				enabled: source.enabled,
				keyIds: [...source.keyIds],
			});
			return { ...current, members: next };
		});
	};

	const updateMember = (index: number, patch: Partial<GroupDraft["members"][number]>) => {
		setDraft((current) => ({
			...current,
			members: current.members.map((member, memberIndex) => (memberIndex === index ? { ...member, ...patch } : member)),
		}));
	};

	const removeMember = (index: number) => {
		setDraft((current) => ({ ...current, members: current.members.filter((_, memberIndex) => memberIndex !== index) }));
	};

	const reorderMember = (index: number, offset: number) => {
		setDraft((current) => ({ ...current, members: moveMember(current.members, index, index + offset) }));
	};

	const handleSave = async () => {
		setSubmitted(true);
		if (hasGroupDraftErrors(errors)) return;
		const payload = buildGroupPayload(draft);
		try {
			if (isEditing && group) {
				await updateGroup({ id: group.id, payload }).unwrap();
				toast.success(t("routingEngine.groups.updated"));
			} else {
				await createGroup(payload).unwrap();
				toast.success(t("routingEngine.groups.created"));
			}
			onClose();
		} catch (error) {
			toast.error(getErrorMessage(error));
		}
	};

	const stickyHeaderValue = draft.stickyHeader.trim();

	return (
		<Sheet open onOpenChange={(open) => !open && onClose()}>
			<SheetContent className="flex w-full flex-col overflow-x-hidden p-4" data-testid="routing-group-sheet">
				<SheetHeader>
					<SheetTitle>{isEditing ? t("routingEngine.groups.editTitle") : t("routingEngine.groups.createTitle")}</SheetTitle>
					<SheetDescription>{t("routingEngine.groups.formDescription")}</SheetDescription>
				</SheetHeader>

				<div className="custom-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto pr-1">
					<div className="space-y-1.5">
						<Label htmlFor="routing-group-name">{t("routingEngine.fields.name")}</Label>
						<Input
							id="routing-group-name"
							value={draft.name}
							onChange={(event) => update({ name: event.target.value })}
							placeholder={t("routingEngine.fields.namePlaceholder")}
							aria-invalid={showErrors && !!errors.name}
						/>
						{showErrors && errors.name && <p className="text-destructive text-xs">{errors.name}</p>}
					</div>

					<div className="space-y-1.5">
						<Label htmlFor="routing-group-model-name">{t("routingEngine.fields.modelName")}</Label>
						<Input
							id="routing-group-model-name"
							className="font-mono"
							value={draft.modelName}
							onChange={(event) => update({ modelName: event.target.value })}
							placeholder={t("routingEngine.fields.modelNamePlaceholder")}
							aria-invalid={!!errors.modelName && (showErrors || !!currentAvailability)}
						/>
						<p className="text-muted-foreground text-xs">{t("routingEngine.fields.modelNameHint")}</p>
						{errors.modelName && (showErrors || (currentAvailability && !currentAvailability.available)) && (
							<p className="text-destructive text-xs">{errors.modelName}</p>
						)}
					</div>

					<div className="space-y-1.5">
						<Label htmlFor="routing-group-description">{t("routingEngine.fields.description")}</Label>
						<Textarea
							id="routing-group-description"
							value={draft.description}
							onChange={(event) => update({ description: event.target.value })}
							placeholder={t("routingEngine.fields.descriptionPlaceholder")}
							rows={2}
						/>
					</div>

					<div className="space-y-1.5">
						<Label>{t("routingEngine.fields.strategy")}</Label>
						<Select value={draft.strategy} onValueChange={(value) => update({ strategy: value as RoutingStrategy })}>
							<SelectTrigger className="w-full" aria-label={t("routingEngine.fields.strategy")}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{ROUTING_STRATEGIES.map((strategy) => (
									<SelectItem key={strategy} value={strategy}>
										{routingStrategyLabel(strategy)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<p className="text-muted-foreground text-xs">{routingStrategyHint(draft.strategy)}</p>
					</div>

					<div className="space-y-1.5">
						<Label htmlFor="routing-group-model-context">{t("routingEngine.fields.modelContext")}</Label>
						<Input
							id="routing-group-model-context"
							type="number"
							min={1}
							value={draft.modelContext}
							onChange={(event) => update({ modelContext: event.target.value })}
							placeholder={defaultModelContext !== null ? String(defaultModelContext) : undefined}
							aria-invalid={showErrors && !!errors.modelContext}
						/>
						<p className="text-muted-foreground text-xs">{t("routingEngine.fields.modelContextHint")}</p>
						{showErrors && errors.modelContext && <p className="text-destructive text-xs">{errors.modelContext}</p>}
					</div>

					<div className="space-y-1.5">
						<Label htmlFor="routing-group-max-output">{t("routingEngine.fields.maxOutputTokens")}</Label>
						<Input
							id="routing-group-max-output"
							type="number"
							min={1}
							value={draft.maxOutputTokens}
							onChange={(event) => update({ maxOutputTokens: event.target.value })}
							placeholder={defaultMaxOutputTokens !== null ? String(defaultMaxOutputTokens) : undefined}
							aria-invalid={showErrors && !!errors.maxOutputTokens}
						/>
						<p className="text-muted-foreground text-xs">{t("routingEngine.fields.maxOutputTokensHint")}</p>
						{showErrors && errors.maxOutputTokens && <p className="text-destructive text-xs">{errors.maxOutputTokens}</p>}
					</div>

					<div className="space-y-3 rounded-sm border p-3">
						<div className="flex items-center justify-between gap-4">
							<div className="space-y-0.5">
								<Label htmlFor="routing-group-sticky">{t("routingEngine.fields.stickyEnabled")}</Label>
								<p className="text-muted-foreground text-xs">{t("routingEngine.fields.stickyEnabledHint")}</p>
							</div>
							<Switch
								id="routing-group-sticky"
								checked={draft.stickyEnabled}
								onCheckedChange={(checked) => update({ stickyEnabled: checked })}
							/>
						</div>

						<div className="space-y-1.5">
							<Label htmlFor="routing-group-ttl">{t("routingEngine.fields.stickyTtl")}</Label>
							<Input
								id="routing-group-ttl"
								type="number"
								min={MIN_STICKY_TTL_SECONDS}
								max={MAX_STICKY_TTL_SECONDS}
								value={draft.stickyTtlSeconds}
								onChange={(event) => update({ stickyTtlSeconds: Number(event.target.value) })}
								aria-invalid={showErrors && !!errors.stickyTtlSeconds}
							/>
							<p className="text-muted-foreground text-xs">
								{t("routingEngine.fields.stickyTtlHint", { min: MIN_STICKY_TTL_SECONDS, max: MAX_STICKY_TTL_SECONDS })}
							</p>
							{showErrors && errors.stickyTtlSeconds && <p className="text-destructive text-xs">{errors.stickyTtlSeconds}</p>}
						</div>

						<div className="space-y-1.5">
							<Label htmlFor="routing-group-header">{t("routingEngine.fields.stickyHeader")}</Label>
							<Input
								id="routing-group-header"
								className="font-mono"
								value={draft.stickyHeader}
								onChange={(event) => update({ stickyHeader: event.target.value })}
								placeholder={DEFAULT_STICKY_HEADER}
							/>
						</div>

						<div className="flex items-center justify-between gap-4">
							<div className="space-y-0.5">
								<Label htmlFor="routing-group-fingerprint">{t("routingEngine.fields.stickyFingerprint")}</Label>
								<p className="text-muted-foreground text-xs">{t("routingEngine.fields.stickyFingerprintHint")}</p>
							</div>
							<Switch
								id="routing-group-fingerprint"
								checked={draft.stickyFingerprint && !!stickyHeaderValue}
								disabled={!stickyHeaderValue}
								onCheckedChange={(checked) => update({ stickyFingerprint: checked })}
							/>
						</div>
					</div>

					<div className="flex items-center justify-between gap-4 rounded-sm border p-3">
						<div className="space-y-0.5">
							<Label htmlFor="routing-group-enabled">{t("routingEngine.fields.enabled")}</Label>
							<p className="text-muted-foreground text-xs">{t("routingEngine.fields.enabledHint")}</p>
						</div>
						<Switch id="routing-group-enabled" checked={draft.enabled} onCheckedChange={(checked) => update({ enabled: checked })} />
					</div>

					<div className="space-y-2">
						<div className="flex items-start justify-between gap-4">
							<div className="space-y-0.5">
								<Label>{t("routingEngine.fields.members")}</Label>
								<p className="text-muted-foreground text-xs">{t("routingEngine.fields.membersHint")}</p>
							</div>
							<Button type="button" variant="outline" size="sm" onClick={addMember}>
								<Plus className="h-4 w-4" />
								{t("routingEngine.actions.addMember")}
							</Button>
						</div>

						{showErrors && errors.members && <p className="text-destructive text-xs">{errors.members}</p>}

						<div className="space-y-2">
							{draft.members.map((member, index) => {
								const memberErrors = errors.memberErrors[member.key];
								return (
									<div key={member.key} className="space-y-2 rounded-sm border p-3">
										<div className="flex items-center justify-between gap-2">
											<span className="text-muted-foreground text-xs">
												{t("routingEngine.fields.position")} {index + 1}
											</span>
											<div className="flex items-center gap-1">
												<Switch
													checked={member.enabled}
													onCheckedChange={(checked) => updateMember(index, { enabled: checked })}
													aria-label={t("routingEngine.fields.memberEnabled")}
												/>
												<Button
													type="button"
													variant="ghost"
													size="icon"
													className="h-7 w-7"
													disabled={index === 0}
													onClick={() => reorderMember(index, -1)}
													aria-label={t("routingEngine.actions.moveUp")}
												>
													<ArrowUp className="h-4 w-4" />
												</Button>
												<Button
													type="button"
													variant="ghost"
													size="icon"
													className="h-7 w-7"
													disabled={index === draft.members.length - 1}
													onClick={() => reorderMember(index, 1)}
													aria-label={t("routingEngine.actions.moveDown")}
												>
													<ArrowDown className="h-4 w-4" />
												</Button>
												<Button
													type="button"
													variant="ghost"
													size="icon"
													className="h-7 w-7"
													onClick={() => removeMember(index)}
													aria-label={t("routingEngine.actions.removeMember")}
												>
													<Trash2 className="h-4 w-4" />
												</Button>
											</div>
										</div>

										<div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_90px]">
												<div className="space-y-1">
													<Label className="text-muted-foreground text-xs">{t("routingEngine.fields.provider")}</Label>
													<Select
														value={member.provider}
														onValueChange={(value) => {
															const models = modelsByProvider.get(value) ?? [];
															updateMember(index, {
																provider: value,
																model: models.includes(member.model) ? member.model : "",
																// Keys belong to the provider, so a switch starts from "all keys".
																keyIds: [],
															});
														}}
													>
														<SelectTrigger className="h-8 w-full" aria-label={t("routingEngine.fields.provider")} aria-invalid={!!memberErrors?.provider}>
															<SelectValue placeholder={t("routingEngine.fields.provider")} />
														</SelectTrigger>
														<SelectContent>
															{member.provider && !providerOptions.includes(member.provider) && (
																<SelectItem value={member.provider}>{member.provider}</SelectItem>
															)}
															{providerOptions.map((provider) => (
																<SelectItem key={provider} value={provider}>
																	{provider}
																</SelectItem>
															))}
														</SelectContent>
													</Select>
												</div>
												<div className="space-y-1">
													<Label className="text-muted-foreground text-xs">{t("routingEngine.fields.model")}</Label>
													<Select
														value={member.model}
														onValueChange={(value) => updateMember(index, { model: value })}
														disabled={!member.provider}
													>
														<SelectTrigger className="h-8 w-full font-mono" aria-label={t("routingEngine.fields.model")} aria-invalid={!!memberErrors?.model}>
															<SelectValue placeholder={t("routingEngine.fields.model")} />
														</SelectTrigger>
														<SelectContent>
															{member.model && !(modelsByProvider.get(member.provider) ?? []).includes(member.model) && (
																<SelectItem value={member.model}>{member.model}</SelectItem>
															)}
															{(modelsByProvider.get(member.provider) ?? []).map((model) => (
																<SelectItem key={model} value={model}>
																	{model}
																</SelectItem>
															))}
														</SelectContent>
													</Select>
												</div>
											<div className="space-y-1">
												<Label className="text-muted-foreground text-xs">{t("routingEngine.fields.weight")}</Label>
																<Input
																	className="h-8"
																	type="number"
																	min={MIN_MEMBER_WEIGHT}
																	max={MAX_MEMBER_WEIGHT}
																	step={0.1}
																	value={member.weight}
													onChange={(event) => updateMember(index, { weight: Number(event.target.value) })}
																	aria-invalid={!!memberErrors?.weight}
																/>
															</div>
												</div>

												{member.provider && (
													<Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => addModelForProvider(index)}>
														<Plus className="mr-1 h-3.5 w-3.5" />
														{t("routingEngine.actions.addModel", { defaultValue: "Add another model" })}
													</Button>
												)}

										<div className="space-y-1">
											<Label className="text-muted-foreground text-xs">{t("routingEngine.fields.keys")}</Label>
											<MemberKeyPicker provider={member.provider} selected={member.keyIds} onChange={(keyIds) => updateMember(index, { keyIds })} />
											<p className="text-muted-foreground text-xs">{t("routingEngine.fields.keysHint")}</p>
										</div>

										{memberErrors?.provider && <p className="text-destructive text-xs">{memberErrors.provider}</p>}
										{memberErrors?.model && <p className="text-destructive text-xs">{memberErrors.model}</p>}
										{memberErrors?.weight && <p className="text-destructive text-xs">{memberErrors.weight}</p>}
									</div>
								);
							})}
						</div>
					</div>
				</div>

				<div className="bg-card sticky bottom-0 shrink-0 border-t pt-4">
					<div className="flex items-center justify-end gap-3">
						<Button type="button" variant="outline" onClick={onClose} disabled={isSaving}>
							{t("routingEngine.actions.cancel")}
						</Button>
						<Button type="button" onClick={handleSave} disabled={isSaving} data-testid="routing-group-save">
							{isSaving ? t("routingEngine.actions.saving") : t("routingEngine.actions.save")}
						</Button>
					</div>
				</div>
			</SheetContent>
		</Sheet>
	);
}

/**
 * Key subset selector for one member: chips for the provider's configured keys
 * plus an "all keys" chip. Selecting none stores an empty list, which the
 * server reads as "use every key of the provider".
 */
function MemberKeyPicker({ provider, selected, onChange }: { provider: string; selected: string[]; onChange: (keyIds: string[]) => void }) {
	const { t } = useTranslation("models");
	const { data: keys, isLoading } = useGetProviderKeysQuery(provider, { skip: !provider });
	if (!provider) return null;
	if (isLoading) return <span className="text-muted-foreground text-xs">…</span>;
	const pool = (keys ?? []).filter((key) => key.enabled !== false);
	if (pool.length === 0) return <span className="text-muted-foreground text-xs">{t("routingEngine.fields.noKeys")}</span>;
	return (
		<div className="flex flex-wrap items-center gap-1.5">
			<Button type="button" size="sm" variant={selected.length === 0 ? "secondary" : "outline"} className="h-7 text-xs" onClick={() => onChange([])}>
				{t("routingEngine.fields.allKeys")} ({pool.length})
			</Button>
			{pool.map((key) => {
				const active = selected.includes(key.id);
				return (
					<Button
						key={key.id}
						type="button"
						size="sm"
						variant={active ? "secondary" : "outline"}
						className="h-7 max-w-[160px] truncate text-xs"
						title={key.name}
						onClick={() => onChange(active ? selected.filter((id) => id !== key.id) : [...selected, key.id])}
					>
						{key.name || key.id.slice(0, 8)}
					</Button>
				);
			})}
		</div>
	);
}
