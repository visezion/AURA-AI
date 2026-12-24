import { OctagonX, Pause, Play, ShieldAlert } from "lucide-react";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { Pill } from "@/components/cc";
import { btnSecondary, btn } from "@/components/ui";
import { clearEmergency, emergencyStop, pauseAura, resumeAura, stopAura } from "@/app/(app)/control/actions";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";

const btnEmergency = `${btn} bg-red-700 text-white shadow-sm hover:bg-red-800`;

export async function ControlBar() {
  const { organization: org, role } = await requireSession();
  const isAdmin = hasRole(role, "admin");
  const canStop = hasRole(role, "editor");
  const state = org.emergencyStop ? "Emergency stop" : org.paused ? "Paused" : "Running";
  const tone = org.emergencyStop ? "red" : org.paused ? "amber" : "green";

  return (
    <section aria-label="Aura controls" className="mb-6 rounded-xl border border-stone-200 bg-white p-4 shadow-sm dark:border-stone-800 dark:bg-stone-900">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="text-sm font-medium text-stone-700 dark:text-stone-300">Aura is</span>
          <Pill tone={tone}>{state}</Pill>
          <span className="text-xs text-stone-500 dark:text-stone-400">Mode: {org.mode.replace("_", " ")}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin && !org.emergencyStop &&
            (org.paused ? (
              <form action={resumeAura}>
                <SubmitButton className={btnSecondary} pendingText="Resuming…">
                  <Play className="size-4" aria-hidden /> Resume
                </SubmitButton>
              </form>
            ) : (
              <form action={pauseAura}>
                <SubmitButton className={btnSecondary} pendingText="Pausing…">
                  <Pause className="size-4" aria-hidden /> Pause
                </SubmitButton>
              </form>
            ))}
          {isAdmin && (
            <form action={stopAura}>
              <ConfirmButton className={btnSecondary} message="Stop Aura? Queued work is cancelled and running cycles are marked cancelled. Aura stays paused until you resume it.">
                <OctagonX className="size-4" aria-hidden /> Stop
              </ConfirmButton>
            </form>
          )}
          {canStop && !org.emergencyStop && (
            <form action={emergencyStop}>
              <ConfirmButton className={btnEmergency} message="Emergency stop: nothing external will happen and no AI will be called until an owner clears it. Continue?">
                <ShieldAlert className="size-4" aria-hidden /> Emergency stop
              </ConfirmButton>
            </form>
          )}
        </div>
      </div>
      {org.emergencyStop && (
        <div className="mt-3 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-950 dark:border-red-800 dark:bg-red-950/40 dark:text-red-100">
          <p className="font-semibold">Emergency stop is active.</p>
          <p className="mt-1">No posts, emails or AI calls will happen. Only an owner can clear this.</p>
          {role === "owner" ? (
            <form action={clearEmergency} className="mt-2 flex flex-wrap items-center gap-2">
              <label htmlFor="resume-confirm" className="text-sm">
                Type <strong>RESUME</strong> to clear:
              </label>
              <input
                id="resume-confirm"
                name="confirm"
                required
                autoComplete="off"
                className="w-32 rounded-lg border border-red-300 bg-white px-2 py-1 text-sm text-stone-900 dark:bg-stone-900 dark:text-stone-100"
              />
              <SubmitButton className={btnSecondary} pendingText="Clearing…">
                Clear emergency stop
              </SubmitButton>
            </form>
          ) : (
            <p className="mt-1">Ask an owner to clear it.</p>
          )}
        </div>
      )}
    </section>
  );
}
