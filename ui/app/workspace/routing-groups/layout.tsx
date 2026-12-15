import { NoPermissionView } from "@/components/noPermissionView";
import { RbacOperation, RbacResource, useRbac } from "@enterprise/lib";
import { createFileRoute } from "@tanstack/react-router";
import RoutingGroupsPage from "./page";

function RouteComponent() {
	const hasModelProvidersAccess = useRbac(RbacResource.ModelProvider, RbacOperation.View);
	if (!hasModelProvidersAccess) {
		return <NoPermissionView entity="routing groups" />;
	}
	return <RoutingGroupsPage />;
}

export const Route = createFileRoute("/workspace/routing-groups")({
	component: RouteComponent,
});
