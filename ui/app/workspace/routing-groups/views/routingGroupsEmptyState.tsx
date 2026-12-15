import { Button } from "@/components/ui/button";
import { Layers } from "lucide-react";
import { useTranslation } from "react-i18next";

export function RoutingGroupsEmptyState({ onCreate }: { onCreate: () => void }) {
	const { t } = useTranslation("models");

	return (
		<div className="flex min-h-[60vh] w-full flex-col items-center justify-center gap-4 py-16 text-center" data-testid="routing-groups-empty">
			<div className="text-muted-foreground">
				<Layers className="h-[5.5rem] w-[5.5rem]" strokeWidth={1} />
			</div>
			<div className="flex flex-col gap-1">
				<h1 className="text-muted-foreground text-xl font-medium">{t("routingEngine.empty.groupsTitle")}</h1>
				<div className="text-muted-foreground mx-auto mt-2 w-full max-w-[600px] text-sm font-normal">
					{t("routingEngine.empty.groupsDescription")}
				</div>
				<div className="mx-auto mt-6 flex flex-row flex-wrap items-center justify-center gap-2">
					<Button onClick={onCreate} data-testid="routing-groups-create-first">
						{t("routingEngine.empty.createGroupCta")}
					</Button>
				</div>
			</div>
		</div>
	);
}
