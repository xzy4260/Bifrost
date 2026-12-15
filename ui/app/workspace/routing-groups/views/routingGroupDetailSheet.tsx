import { Badge } from "@/components/ui/badge";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { dateFnsLocale } from "@/lib/i18n/dateLocale";
import type { RoutingDecision, RoutingGroup, RoutingMemberHealth } from "@/lib/types/routing";
import { routingStrategyLabel } from "@/lib/types/routing";
import { formatDistanceToNow } from "date-fns";
import { useTranslation } from "react-i18next";
import RoutingDecisionsTable from "./routingDecisionsTable";

function memberKey(groupId: string, provider: string, model: string): string {
	return `${groupId}|${provider}|${model}`;
}

interface RoutingGroupDetailSheetProps {
	group: RoutingGroup;
	membersHealth: RoutingMemberHealth[];
	decisions: RoutingDecision[];
	onClose: () => void;
}

export default function RoutingGroupDetailSheet({ group, membersHealth, decisions, onClose }: RoutingGroupDetailSheetProps) {
	const { t, i18n } = useTranslation("models");

	const healthByMember = new Map(membersHealth.map((member) => [memberKey(member.group_id, member.provider, member.model), member]));
	// Members are shown in evaluation order, which is what the strategy walks.
	const members = [...group.members].sort((a, b) => a.position - b.position);

	const coolingUntil = (value?: string): string | null => {
		if (!value) return null;
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return null;
		return formatDistanceToNow(date, { addSuffix: true, locale: dateFnsLocale(i18n.resolvedLanguage) });
	};

	return (
		<Sheet open onOpenChange={(open) => !open && onClose()}>
			<SheetContent className="flex w-full flex-col overflow-x-hidden p-4" data-testid="routing-group-detail-sheet">
				<SheetHeader>
					<SheetTitle>{group.name}</SheetTitle>
					<SheetDescription>{group.description || t("routingEngine.groups.noDescription")}</SheetDescription>
				</SheetHeader>

				<div className="custom-scrollbar min-h-0 flex-1 space-y-6 overflow-y-auto pr-1">
					<div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
						<div className="space-y-1">
							<p className="text-muted-foreground text-xs">{t("routingEngine.fields.modelName")}</p>
							<Badge variant="outline" className="font-mono">
								{group.model_name}
							</Badge>
						</div>
						<div className="space-y-1">
							<p className="text-muted-foreground text-xs">{t("routingEngine.fields.strategy")}</p>
							<p className="text-sm">{routingStrategyLabel(group.strategy)}</p>
						</div>
						<div className="space-y-1">
							<p className="text-muted-foreground text-xs">{t("routingEngine.fields.enabled")}</p>
							<Badge variant={group.enabled ? "success" : "outline"}>
								{group.enabled ? t("routingEngine.groups.enabledOn") : t("routingEngine.groups.enabledOff")}
							</Badge>
						</div>
						<div className="space-y-1">
							<p className="text-muted-foreground text-xs">{t("routingEngine.fields.stickyEnabled")}</p>
							<p className="text-sm">
								{group.sticky_enabled
									? t("routingEngine.groups.stickySummary", { ttl: group.sticky_ttl_seconds, header: group.sticky_header })
									: t("routingEngine.groups.enabledOff")}
							</p>
						</div>
						<div className="space-y-1">
							<p className="text-muted-foreground text-xs">{t("routingEngine.fields.stickyFingerprint")}</p>
							<p className="text-sm">{group.sticky_fingerprint ? t("routingEngine.groups.enabledOn") : t("routingEngine.groups.enabledOff")}</p>
						</div>
						<div className="space-y-1">
							<p className="text-muted-foreground text-xs">{t("routingEngine.groups.version")}</p>
							<p className="text-sm">{group.config_version}</p>
						</div>
					</div>

					<section className="space-y-2">
						<h3 className="text-sm font-medium">{t("routingEngine.groups.membersTitle")}</h3>
						<div className="overflow-x-auto">
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>{t("routingEngine.fields.position")}</TableHead>
										<TableHead>{t("routingEngine.fields.provider")}</TableHead>
										<TableHead>{t("routingEngine.fields.model")}</TableHead>
										<TableHead>{t("routingEngine.fields.weight")}</TableHead>
										<TableHead>{t("routingEngine.health.title")}</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{members.map((member) => {
										const health = healthByMember.get(memberKey(group.id, member.provider, member.model));
										const cooling = health?.cooling ?? false;
										const until = coolingUntil(health?.cooling_until);
										return (
											<TableRow key={member.id || `${member.provider}-${member.model}`}>
												<TableCell className="text-muted-foreground text-xs">{member.position}</TableCell>
												<TableCell className="text-sm">{member.provider}</TableCell>
												<TableCell className="font-mono text-xs">{member.model}</TableCell>
												<TableCell className="text-sm">{member.weight}</TableCell>
												<TableCell>
													<div className="flex flex-wrap items-center gap-1">
														{!member.enabled ? (
															<Badge variant="outline">{t("routingEngine.health.disabled")}</Badge>
														) : cooling ? (
															<Badge variant="warning">{t("routingEngine.health.cooling")}</Badge>
														) : (
															<Badge variant="success">{t("routingEngine.health.healthy")}</Badge>
														)}
														{until && (
															<span className="text-muted-foreground text-xs">
																{t("routingEngine.health.coolingUntil", { time: until })}
															</span>
														)}
														{health?.failures ? (
															<span className="text-muted-foreground text-xs">
																{t("routingEngine.health.failures", { failed: health.failures })}
															</span>
														) : null}
													</div>
												</TableCell>
											</TableRow>
										);
									})}
								</TableBody>
							</Table>
						</div>
					</section>

					<section className="space-y-2">
						<h3 className="text-sm font-medium">{t("routingEngine.groups.decisionsTitle")}</h3>
						<RoutingDecisionsTable decisions={decisions} />
					</section>
				</div>
			</SheetContent>
		</Sheet>
	);
}
