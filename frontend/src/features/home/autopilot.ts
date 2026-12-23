import { useTenancy } from "../../tenancy/TenancyProvider";
import { useEmergencyStops } from "../settings/EmergencySettings";

export type AutopilotState = { state: "running" | "stopped" | "unknown"; label: string; note: string; capabilities: string[] };

/** Autopilot status from the emergency-stop query. Only admins can read it; everyone else sees "supervised". */
export function useAutopilot(): AutopilotState {
  const { active, isAdmin } = useTenancy();
  const stops = useEmergencyStops(active?.tenant_id ?? "", isAdmin && !!active);
  if (!isAdmin || !active) return { state: "unknown", label: "Autopilot supervised", note: "Emergency-stop state is visible to admins", capabilities: [] };
  if (stops.isPending) return { state: "unknown", label: "Autopilot checking", note: "Reading emergency-stop state", capabilities: [] };
  if (stops.isError) return { state: "unknown", label: "Autopilot status unknown", note: "Could not read emergency-stop state", capabilities: [] };
  const list = stops.data ?? [];
  if (list.length > 0) return { state: "stopped", label: "Autopilot stopped", note: "Emergency stop active", capabilities: list.map((s) => s.capability) };
  return { state: "running", label: "Autopilot running", note: "No emergency stop engaged", capabilities: [] };
}
