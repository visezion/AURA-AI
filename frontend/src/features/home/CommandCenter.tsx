import { Link } from "react-router-dom";
import { CoreDashboard } from "./CoreDashboard";
import { useAutopilot } from "./autopilot";

/** Home: the AURA Core dashboard only. Details live in their own sections (Content, Calendar, Settings > Activity). */
export function CommandCenter() {
  const autopilot = useAutopilot();
  return (
    <>
      <CoreDashboard />
      {autopilot.state === "stopped" && (
        <div className="notice notice-danger" role="alert">
          Emergency stop active: {autopilot.capabilities.join(", ")}. <Link to="/settings/emergency">Manage</Link>
        </div>
      )}
    </>
  );
}
