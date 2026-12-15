import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getLocale } from "@/lib/i18n";
import type { RoutingDecision } from "@/lib/types/routing";
import { routingStrategyLabel } from "@/lib/types/routing";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";

function formatDecisionTime(value: string): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	return date.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function statusVariant(status: RoutingDecision["status"]): "success" | "destructive" | "outline" {
	if (status === "success") return "success";
	if (status === "failed") return "destructive";
	return "outline";
}

/** Node-local decision log. `decisions` is already limited by the overview query. */
export default function RoutingDecisionsTable({ decisions, className }: { decisions: RoutingDecision[]; className?: string }) {
	const { t } = useTranslation("models");

	if (decisions.length === 0) {
		return <p className="text-muted-foreground py-6 text-center text-sm">{t("routingEngine.decisions.empty")}</p>;
	}

	return (
		<div className={cn("overflow-x-auto", className)}>
			<Table containerClassName="overflow-visible">
				<TableHeader>
					<TableRow>
						<TableHead>{t("routingEngine.decisions.colTime")}</TableHead>
						<TableHead>{t("routingEngine.decisions.colGroup")}</TableHead>
						<TableHead>{t("routingEngine.decisions.colRequested")}</TableHead>
						<TableHead>{t("routingEngine.decisions.colSelected")}</TableHead>
						<TableHead>{t("routingEngine.decisions.colSticky")}</TableHead>
						<TableHead>{t("routingEngine.decisions.colAttempts")}</TableHead>
						<TableHead>{t("routingEngine.decisions.colStatus")}</TableHead>
						<TableHead>{t("routingEngine.decisions.colError")}</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{decisions.map((decision) => {
						const selected = `${decision.selected_provider}/${decision.selected_model}`;
						const served =
							decision.served_provider && decision.served_model && `${decision.served_provider}/${decision.served_model}` !== selected
								? `${decision.served_provider}/${decision.served_model}`
								: null;
						return (
							<TableRow key={`${decision.request_id}-${decision.time}`}>
								<TableCell className="text-muted-foreground text-xs whitespace-nowrap">{formatDecisionTime(decision.time)}</TableCell>
								<TableCell className="max-w-[180px] truncate text-sm">
									{decision.group_name}
									<span className="text-muted-foreground ml-1 text-xs">{routingStrategyLabel(decision.strategy)}</span>
								</TableCell>
								<TableCell className="font-mono text-xs">{decision.requested_model}</TableCell>
								<TableCell className="font-mono text-xs whitespace-nowrap">
									{selected}
									{served && <span className="text-muted-foreground"> → {served}</span>}
								</TableCell>
								<TableCell>
									{decision.sticky_hit ? (
										<Badge variant="default">{t("routingEngine.decisions.stickyHit")}</Badge>
									) : decision.sticky_eligible ? (
										<Badge variant="outline">{t("routingEngine.decisions.stickyMiss")}</Badge>
									) : (
										<span className="text-muted-foreground text-xs">—</span>
									)}
								</TableCell>
								<TableCell className="text-sm">{decision.attempts}</TableCell>
								<TableCell>
									<Badge variant={statusVariant(decision.status)}>{t(`routingEngine.decisions.status.${decision.status}`)}</Badge>
								</TableCell>
								<TableCell className="text-muted-foreground text-xs">{decision.error_class ?? "—"}</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
		</div>
	);
}
