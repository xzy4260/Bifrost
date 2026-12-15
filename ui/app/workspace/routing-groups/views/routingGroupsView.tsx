import FullPageLoader from "@/components/fullPageLoader";
import { LoadErrorView } from "@/components/loadErrorView";
import PageTitle from "@/components/pageTitle";
import {
	AlertDialog,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/alertDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdownMenu";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
	getErrorMessage,
	useDeleteRoutingGroupMutation,
	useGetRoutingGroupsQuery,
	useGetRoutingMemberHealthQuery,
	useGetRoutingOverviewQuery,
	useSetRoutingGroupEnabledMutation,
} from "@/lib/store";
import { RoutingGroup, routingStrategyLabel } from "@/lib/types/routing";
import { showLoadError } from "@/lib/utils/loadError";
import { Edit, MoreHorizontal, PlusIcon, RotateCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import RoutingDecisionsTable from "./routingDecisionsTable";
import RoutingGroupDetailSheet from "./routingGroupDetailSheet";
import RoutingGroupSheet from "./routingGroupSheet";
import { RoutingGroupsEmptyState } from "./routingGroupsEmptyState";
import RoutingOverviewStrip from "./routingOverviewStrip";

const OVERVIEW_LIMIT = 20;

export default function RoutingGroupsView() {
	const { t } = useTranslation("models");

	const { data: groups, isLoading, error, refetch: refetchGroups, isFetching: isFetchingGroups } = useGetRoutingGroupsQuery();
	const { data: overview, refetch: refetchOverview, isFetching: isFetchingOverview } = useGetRoutingOverviewQuery({ limit: OVERVIEW_LIMIT });
	const { data: membersHealth, refetch: refetchMembersHealth, isFetching: isFetchingHealth } = useGetRoutingMemberHealthQuery();
	const [setGroupEnabled] = useSetRoutingGroupEnabledMutation();
	const [deleteGroup, { isLoading: isDeleting }] = useDeleteRoutingGroupMutation();

	// Everything on this page comes from three node-local reads, so the refresh
	// button re-runs all of them; health and counters move without a config change.
	const isRefreshing = isFetchingGroups || isFetchingOverview || isFetchingHealth;
	const refresh = () => {
		void refetchGroups();
		void refetchOverview();
		void refetchMembersHealth();
	};

	// `undefined` = closed, `null` = create, a group = edit.
	const [formTarget, setFormTarget] = useState<RoutingGroup | null | undefined>(undefined);
	const [detailGroupId, setDetailGroupId] = useState<string | null>(null);
	const [deleteTarget, setDeleteTarget] = useState<RoutingGroup | null>(null);
	const [deleteError, setDeleteError] = useState<string | null>(null);

	const detailGroup = detailGroupId ? (groups ?? []).find((group) => group.id === detailGroupId) : undefined;
	const detailDecisions = (overview?.decisions ?? []).filter((decision) => decision.group_id === detailGroupId);

	const handleToggleEnabled = async (group: RoutingGroup, enabled: boolean) => {
		try {
			await setGroupEnabled({ id: group.id, enabled }).unwrap();
		} catch (toggleError) {
			toast.error(getErrorMessage(toggleError));
		}
	};

	const handleDelete = async () => {
		if (!deleteTarget) return;
		setDeleteError(null);
		try {
			await deleteGroup(deleteTarget.id).unwrap();
			toast.success(t("routingEngine.groups.deleted"));
			setDeleteTarget(null);
		} catch (deleteFailure) {
			// 409 means routes still target this group; keep the dialog open with the message.
			setDeleteError(getErrorMessage(deleteFailure));
		}
	};

	if (isLoading) return <FullPageLoader />;

	if (showLoadError(error, groups)) {
		return <LoadErrorView entity="routing groups" error={error} onRetry={() => void refetchGroups()} testId="routing-groups-load-error" />;
	}

	const openCreate = () => {
		setDeleteError(null);
		setFormTarget(null);
	};

	return (
		<>
			<PageTitle title={t("routingEngine.groups.title")}>{t("routingEngine.groups.description")}</PageTitle>

			<div className="flex justify-end">
				<Button variant="outline" size="sm" onClick={refresh} disabled={isRefreshing} data-testid="routing-groups-refresh">
					<RotateCw className={isRefreshing ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
					{t("routingEngine.actions.refresh")}
				</Button>
			</div>

			{formTarget !== undefined && <RoutingGroupSheet group={formTarget} onClose={() => setFormTarget(undefined)} />}
			{detailGroup && (
				<RoutingGroupDetailSheet
					group={detailGroup}
					membersHealth={membersHealth ?? []}
					decisions={detailDecisions}
					onClose={() => setDetailGroupId(null)}
				/>
			)}

			<AlertDialog
				open={!!deleteTarget}
				onOpenChange={(open) => {
					if (!open) {
						setDeleteTarget(null);
						setDeleteError(null);
					}
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>{t("routingEngine.groups.deleteTitle")}</AlertDialogTitle>
						<AlertDialogDescription>
							{t("routingEngine.groups.deleteDescription", { name: deleteTarget?.name ?? "" })}
						</AlertDialogDescription>
					</AlertDialogHeader>
					{deleteError && <p className="text-destructive text-sm">{deleteError}</p>}
					<AlertDialogFooter>
						<AlertDialogCancel>{t("routingEngine.actions.cancel")}</AlertDialogCancel>
						<Button variant="destructive" onClick={() => void handleDelete()} disabled={isDeleting}>
							{isDeleting ? t("routingEngine.actions.deleting") : t("routingEngine.actions.delete")}
						</Button>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>

			{groups && groups.length === 0 ? (
				<RoutingGroupsEmptyState onCreate={openCreate} />
			) : (
				<div className="space-y-8">
					<RoutingOverviewStrip overview={overview} />

					<section className="space-y-3">
						<div className="flex flex-wrap items-center justify-between gap-3">
							<h2 className="text-sm font-medium">{t("routingEngine.groups.tableTitle")}</h2>
							<Button onClick={openCreate} data-testid="routing-groups-create">
								<PlusIcon className="h-4 w-4" />
								{t("routingEngine.groups.newGroup")}
							</Button>
						</div>

						<div className="overflow-x-auto">
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>{t("routingEngine.fields.name")}</TableHead>
										<TableHead>{t("routingEngine.fields.modelName")}</TableHead>
										<TableHead>{t("routingEngine.fields.strategy")}</TableHead>
										<TableHead>{t("routingEngine.groups.membersColumn")}</TableHead>
										<TableHead>{t("routingEngine.groups.routesColumn")}</TableHead>
										<TableHead>{t("routingEngine.fields.stickyEnabled")}</TableHead>
										<TableHead>{t("routingEngine.fields.enabled")}</TableHead>
										<TableHead className="text-right">{t("routingEngine.groups.actionsColumn")}</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{(groups ?? []).map((group) => {
										const row = overview?.groups.find((candidate) => candidate.id === group.id);
										const total = row?.member_count ?? group.members.filter((member) => member.enabled).length;
										const healthy = row?.healthy_count ?? total;
										return (
											<TableRow
												key={group.id}
												role="button"
												tabIndex={0}
												className="cursor-pointer"
												onClick={() => setDetailGroupId(group.id)}
												onKeyDown={(event) => {
													if (event.key === "Enter" || event.key === " ") {
														event.preventDefault();
														setDetailGroupId(group.id);
													}
												}}
												data-testid={`routing-group-row-${group.name}`}
											>
												<TableCell className="max-w-[220px]">
													<div className="truncate text-sm font-medium">{group.name}</div>
													{group.description && (
														<div className="text-muted-foreground truncate text-xs">{group.description}</div>
													)}
												</TableCell>
												<TableCell>
													<Badge variant="outline" className="font-mono">
														{group.model_name}
													</Badge>
												</TableCell>
												<TableCell>
													<Badge variant="secondary">{routingStrategyLabel(group.strategy)}</Badge>
												</TableCell>
												<TableCell className="text-sm">
													{t("routingEngine.groups.membersSummary", { healthy, total })}
												</TableCell>
												<TableCell className="text-sm">{row?.route_count ?? "—"}</TableCell>
												<TableCell>
													<Badge variant={group.sticky_enabled ? "default" : "outline"}>
														{group.sticky_enabled ? t("routingEngine.groups.stickyOn") : t("routingEngine.groups.stickyOff")}
													</Badge>
												</TableCell>
												<TableCell onClick={(event) => event.stopPropagation()}>
													<Switch
														checked={group.enabled}
														onAsyncCheckedChange={(checked) => handleToggleEnabled(group, checked)}
														aria-label={t("routingEngine.groups.toggleAria", { name: group.name })}
													/>
												</TableCell>
												<TableCell className="text-right" onClick={(event) => event.stopPropagation()}>
													<DropdownMenu>
														<DropdownMenuTrigger asChild>
															<Button
																variant="ghost"
																size="icon"
																className="h-8 w-8"
																aria-label={t("routingEngine.groups.actionsAria", { name: group.name })}
															>
																<MoreHorizontal className="h-4 w-4" />
															</Button>
														</DropdownMenuTrigger>
														<DropdownMenuContent align="end">
															<DropdownMenuItem className="cursor-pointer" onSelect={() => setFormTarget(group)}>
																<Edit className="h-4 w-4" />
																{t("routingEngine.actions.edit")}
															</DropdownMenuItem>
															<DropdownMenuItem
																variant="destructive"
																className="cursor-pointer"
																onSelect={() => {
																	setDeleteError(null);
																	setDeleteTarget(group);
																}}
															>
																<Trash2 className="h-4 w-4" />
																{t("routingEngine.actions.delete")}
															</DropdownMenuItem>
														</DropdownMenuContent>
													</DropdownMenu>
												</TableCell>
											</TableRow>
										);
									})}
								</TableBody>
							</Table>
						</div>
					</section>

					<section className="space-y-3">
						<h2 className="text-sm font-medium">{t("routingEngine.decisions.title")}</h2>
						<RoutingDecisionsTable decisions={overview?.decisions ?? []} />
					</section>
				</div>
			)}
		</>
	);
}
