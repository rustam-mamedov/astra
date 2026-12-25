import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { DemoScenario } from "@/mock/seed/scenario";

interface DevToolsState {
  simulatorPaused: boolean;
  rareEvents: boolean;
  failNextAction: boolean;
  panelOpen: boolean;
  /** The state the demo data starts in; takes effect when the data is generated. */
  scenario: DemoScenario;
  setSimulatorPaused: (v: boolean) => void;
  setRareEvents: (v: boolean) => void;
  setFailNextAction: (v: boolean) => void;
  setPanelOpen: (v: boolean) => void;
  setScenario: (v: DemoScenario) => void;
}

/** Developer tools of the demo (mock) mode. */
export const useDevToolsStore = create<DevToolsState>()(
  persist(
    (set) => ({
      simulatorPaused: false,
      rareEvents: true,
      failNextAction: false,
      panelOpen: false,
      scenario: "healthy",
      setSimulatorPaused: (simulatorPaused) => set({ simulatorPaused }),
      setRareEvents: (rareEvents) => set({ rareEvents }),
      setFailNextAction: (failNextAction) => set({ failNextAction }),
      setPanelOpen: (panelOpen) => set({ panelOpen }),
      setScenario: (scenario) => set({ scenario }),
    }),
    { name: "astra.devtools" },
  ),
);
