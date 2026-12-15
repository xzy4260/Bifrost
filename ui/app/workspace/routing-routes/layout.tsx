import { NoPermissionView } from "@/components/noPermissionView";
import { RbacOperation, RbacResource, useRbac } from "@enterprise/lib";
import { createFileRoute } from "@tanstack/react-router";
import RoutingRoutesPage from "./page";

function RouteComponent() {
	const hasModelProvidersAccess = useRbac(RbacResource.ModelProvider, RbacOperation.View);
	if (!hasModelProvidersAccess) {
		return <NoPermissionView entity="routing routes" />;
	}
	return <RoutingRoutesPage />;
}

export const Route = createFileRoute("/workspace/routing-routes")({
	component: RouteComponent,
});
