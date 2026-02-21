import React from "react";
import * as Icons from "lucide-react";

export interface SessionCreatorScreenProps {
  state: string;
}

/**
 * States:
 * - default: Default - Agent selected (one), prompt filled, context options, enabled "Start Session" button.
 * - noAgentSelected: No agent selected, empty prompt, disabled "Start Session" button.
 */
const SessionCreatorScreen: React.FC<SessionCreatorScreenProps> = ({ state }) => {
  const renderHeader = () => (
    <header className="h-16 border-b border-[#EC4899] bg-[#000000] flex items-center justify-between px-6 relative z-20">
      <div className="flex items-center space-x-8">
        <div className="font-['JetBrains_Mono'] font-bold text-xl text-[#EC4899] tracking-tight">
          <span className="text-[#F5F5F5]">&gt;&gt;</span> RECURSIVE_FACTORY
        </div>
        <nav className="hidden md:flex items-center space-x-6 font-['JetBrains_Mono'] text-sm text-[#F5F5F5]">
          {[
            { icon: Icons.LayoutDashboard, label: "Dashboard" },
            { icon: Icons.FolderKanban, label: "Projects", active: true },
            { icon: Icons.Search, label: "Investigations" },
          ].map((item) => (
            <button
              key={item.label}
              className={`flex items-center space-x-2 transition-colors ${
                item.active ? "text-[#EC4899]" : "hover:text-[#EC4899]"
              }`}
            >
              <item.icon className="w-4 h-4" />
              <span className="uppercase">{item.label}</span>
            </button>
          ))}
        </nav>
      </div>
      <div className="flex items-center space-x-4">
        <div className="w-8 h-8 rounded-full border border-[#EC4899] flex items-center justify-center bg-[#111111] overflow-hidden">
           <img
            src="./images/profile-placeholder.jpg"
            alt="Profile avatar of a 30 year old male with short hair and glasses"
            data-context="User Profile Avatar"
            className="w-full h-full object-cover"
          />
        </div>
      </div>
    </header>
  );

  const renderProjectSubNav = () => (
    <nav className="border-b border-[#EC4899] bg-[#111111]">
      <div className="flex items-center justify-between px-6 py-3">
        <div className="flex items-center space-x-8">
          {[
            { id: "overview", label: "OVERVIEW" },
            { id: "sessions", label: "SESSIONS", active: true },
            { id: "repos", label: "REPOSITORIES" },
            { id: "docs", label: "DOCUMENTATION" },
          ].map((item) => (
            <button
              key={item.id}
              className={`font-['JetBrains_Mono'] text-sm uppercase tracking-wider relative transition-colors duration-200 ${
                item.active ? "text-[#EC4899]" : "text-[#F5F5F5] hover:text-[#EC4899]"
              }`}
            >
              {item.label}
              {item.active && (
                <div className="absolute bottom-[-13px] left-0 w-full h-[2px] bg-[#EC4899] shadow-[0_0_10px_#EC4899]" />
              )}
            </button>
          ))}
        </div>
      </div>
    </nav>
  );

  const renderAgentCard = (name: string, desc: string, type: string, selected: boolean) => (
    <div
      className={`p-4 border bg-[#000000] cursor-pointer transition-all clip-path-polygon h-full ${
        selected ? "border-[#EC4899] shadow-[0_0_10px_#EC4899]" : "border-[#111111] hover:border-[#EC4899]"
      }`}
    >
      <div className="flex justify-between items-start mb-2">
        <div className="font-['JetBrains_Mono'] text-sm font-bold text-[#F5F5F5]">{name}</div>
        {selected && <Icons.CheckCircle className="w-4 h-4 text-[#EC4899]" />}
      </div>
      <div className="font-['JetBrains_Mono'] text-[10px] uppercase text-[#F5F5F5] opacity-40 mb-2">{type}</div>
      <div className="font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-70">{desc}</div>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}
      {renderProjectSubNav()}

      <main className="flex-1 p-6 md:p-10 overflow-y-auto custom-scrollbar">
        <div className="max-w-4xl mx-auto">
          <h1 className="font-['JetBrains_Mono'] text-3xl font-bold text-[#F5F5F5] mb-2">
            INITIALIZE_SESSION
          </h1>
          <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-50 mb-10">
            Configure parameters for autonomous development cycle.
          </p>

          <div className="space-y-8 pb-20">
            {/* Agent Selection */}
            <div>
              <h2 className="font-['JetBrains_Mono'] text-sm uppercase text-[#EC4899] mb-4 flex items-center">
                <Icons.Bot className="w-4 h-4 mr-2" />
                Select Agent
              </h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {renderAgentCard(
                  "Feature Dev Alpha",
                  "Specialized in building new features from scratch using modern frameworks.",
                  "General Purpose",
                  state === "default"
                )}
                {renderAgentCard(
                  "Bug Hunter X",
                  "Optimized for debugging, error analysis, and log tracing.",
                  "Debugging",
                  false
                )}
                {renderAgentCard(
                  "Security Sentinel",
                  "Performs static analysis, vulnerability scanning, and compliance checks.",
                  "Security",
                  false
                )}
                {renderAgentCard(
                  "Refactor Bot",
                  "Focuses on code cleanup, optimization, and technical debt reduction.",
                  "Maintenance",
                  false
                )}
              </div>
            </div>

            {/* Prompt Input */}
            <div>
              <h2 className="font-['JetBrains_Mono'] text-sm uppercase text-[#EC4899] mb-4 flex items-center">
                <Icons.Terminal className="w-4 h-4 mr-2" />
                Objective Prompt
              </h2>
              <div className="border border-[#EC4899] bg-[#000000] p-1 clip-path-polygon">
                <textarea
                  className="w-full h-48 bg-[#111111] text-[#F5F5F5] font-['JetBrains_Mono'] text-sm p-4 focus:outline-none resize-none custom-scrollbar placeholder:text-[#666666]"
                  placeholder="Describe the desired outcome..."
                  value={state === "default" ? "Implement a new OAuth 2.0 provider integration for Google login, ensuring it follows the existing auth service pattern and updates the documentation accordingly." : ""}
                />
              </div>
              <div className="flex justify-between mt-2 font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-50">
                <span>Markdown Supported</span>
                <span>{state === "default" ? "142" : "0"} / 4000</span>
              </div>
            </div>

            {/* Context Options */}
            <div>
              <h2 className="font-['JetBrains_Mono'] text-sm uppercase text-[#EC4899] mb-4 flex items-center">
                <Icons.Database className="w-4 h-4 mr-2" />
                Context Scope
              </h2>
              <div className="space-y-3">
                {[
                  { label: "Include parent repository history", checked: true },
                  { label: "Analyze dependent services", checked: true },
                  { label: "Fetch latest documentation", checked: false },
                  { label: "Enable external API access", checked: true },
                ].map((opt, i) => (
                  <label key={i} className="flex items-center space-x-3 cursor-pointer group">
                    <div className={`w-4 h-4 border flex items-center justify-center shrink-0 ${opt.checked ? 'bg-[#EC4899] border-[#EC4899]' : 'bg-[#000000] border-[#EC4899]'} group-hover:border-[#F472B6]`}>
                      {opt.checked && <Icons.Check className="w-2.5 h-2.5 text-black" />}
                    </div>
                    <span className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5]">{opt.label}</span>
                  </label>
                ))}
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex justify-end pt-4 pb-4 border-t border-[#111111] sticky bottom-0 bg-[#000000] z-10">
              <button
                className={`px-8 py-3 font-['JetBrains_Mono'] font-bold text-sm uppercase transition-all clip-path-polygon flex items-center ${
                  state === "default"
                    ? "bg-[#EC4899] text-black hover:bg-[#F472B6] shadow-[0_0_15px_#EC4899]"
                    : "bg-[#222222] text-[#888888] opacity-100 cursor-not-allowed border border-[#444]"
                }`}
              >
                <Icons.Zap className="w-4 h-4 mr-2" />
                Start Session
              </button>
            </div>
          </div>
        </div>
      </main>

      <footer className="h-8 border-t border-[#EC4899] bg-[#111111] flex items-center justify-between px-4 font-['JetBrains_Mono'] text-xs">
        <div className="flex items-center text-[#22C55E]">
          <Icons.Circle className="w-2 h-2 mr-2 fill-current" />
          FACTORY::ONLINE
        </div>
        <div className="text-[#F5F5F5] opacity-50">
          LAT: 12ms | MEM: 128MB | V: 2.4.1
        </div>
      </footer>

      <style>{`
        .clip-path-polygon {
          clip-path: polygon(
            0 0,
            100% 0,
            100% calc(100% - 10px),
            calc(100% - 10px) 100%,
            0 100%
          );
        }
        .custom-scrollbar::-webkit-scrollbar {
          width: 6px;
        }
        .custom-scrollbar::-webkit-scrollbar-track {
          background: #000000;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb {
          background: #EC4899;
        }
      `}</style>
    </div>
  );
};

export default SessionCreatorScreen;