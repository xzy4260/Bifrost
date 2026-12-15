import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { routingPercent, routingStickyHitRate, routingSuccessRate, RoutingOverview } from "@/lib/types/routing";
import { useTranslation } from "react-i18next";

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
	return (
		<Card className="gap-1 py-3">
			<CardHeader className="gap-1 px-4">
				<CardDescription className="text-xs">{label}</CardDescription>
				<CardTitle className="text-xl">{value}</CardTitle>
				{hint && <p className="text-muted-foreground text-xs">{hint}</p>}
			</CardHeader>
		</Card>
	);
}

/** Node-local counters shown above the groups table. */
export default function RoutingOverviewStrip({ overview }: { overview?: RoutingOverview }) {
	const { t } = useTranslation("models");
	const stats = overview?.stats;

	return (
		<div className="space-y-2">
			<div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
				<StatCard label={t("routingEngine.overview.totalGroups")} value={String(overview?.total_groups ?? 0)} />
				<StatCard label={t("routingEngine.overview.enabledGroups")} value={String(overview?.enabled_groups ?? 0)} />
				<StatCard label={t("routingEngine.overview.routes")} value={String(overview?.total_routes ?? 0)} />
				<StatCard
					label={t("routingEngine.overview.requests")}
					value={String(stats?.requests ?? 0)}
					hint={t("routingEngine.overview.failuresHint", { failed: stats?.failures ?? 0 })}
				/>
				<StatCard label={t("routingEngine.overview.successRate")} value={routingPercent(routingSuccessRate(stats))} />
				<StatCard label={t("routingEngine.overview.stickyHitRate")} value={routingPercent(routingStickyHitRate(stats))} />
			</div>
			<p className="text-muted-foreground text-xs">{t("routingEngine.overview.nodeLocal", { mode: overview?.runtime_mode ?? "—" })}</p>
		</div>
	);
}
