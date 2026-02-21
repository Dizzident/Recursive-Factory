import React from "react";
import * as Icons from "lucide-react";

export interface AgentManagementScreenProps {
  state: string;
}

/**
 * States:
 * - default: Default - List of agents on left, details of selected agent on right.
 * - createAgentModal: Create Agent Modal open - inputs for name, description, system prompt, capabilities.
 * - saveVersionNoteModal: Save Version Note Modal open - prompt for changelog note before saving.
 */
const AgentManagementScreen: React.FC<AgentManagementScreenProps> = ({ state }) => {
  const renderHeader = () => (
    <header className="h-16 border-b border-[#EC4899] bg-[#000000] flex items-center justify-between px-6 relative z-20">
      <div className="flex items-center space-x-8">
        <div className="font-['JetBrains_Mono'] font-bold text-xl text-[#EC4899] tracking-tight">
          <span className="text-[#F5F5F5]">&gt;&gt;</span> RECURSIVE_FACTORY
        </div>
        <nav className="hidden md:flex items-center space-x-6 font-['JetBrains_Mono'] text-sm text-[#F5F5F5]">
          {[
            { icon: Icons.LayoutDashboard, label: "Dashboard" },
            { icon: Icons.FolderKanban, label: "Projects" },
            { icon: Icons.Search, label: "Investigations" },
            { icon: Icons.Zap, label: "Pipeline" },
            { icon: Icons.Bot, label: "Agents", active: true },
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

  const renderAgentListItem = (name: string, version: string, active: boolean) => (
    <div
      className={`p-4 border-b border-[#111111] cursor-pointer transition-all group ${
        active ? "bg-[#EC4899] bg-opacity-10 border-l-4 border-l-[#EC4899]" : "hover:bg-[#111111]"
      }`}
    >
      <div className="flex justify-between items-center mb-1">
        <div className={`font-['JetBrains_Mono'] text-sm font-bold ${active ? "text-[#EC4899]" : "text-[#F5F5F5]"}`}>
          {name}
        </div>
        {active && <Icons.ChevronsRight className="w-4 h-4 text-[#EC4899]" />}
      </div>
      <div className="font-['JetBrains_Mono'] text-[10px] uppercase text-[#F5F5F5] opacity-40">
        v{version}
      </div>
    </div>
  );

  const renderCreateAgentModal = () => (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-90 backdrop-blur-sm py-8">
      <div className="bg-[#111111] border border-[#EC4899] w-full max-w-2xl p-1 clip-path-polygon relative shadow-[0_0_50px_rgba(236,72,153,0.2)]">
        <div className="bg-[#000000] p-6 flex flex-col" style={{ maxHeight: 'calc(100vh - 4rem)' }}>
          <div className="flex items-center justify-between mb-6 flex-shrink-0">
            <h2 className="font-['JetBrains_Mono'] text-xl text-[#EC4899] uppercase">
              Define New Agent
            </h2>
            <button className="text-[#F5F5F5] hover:text-[#EC4899]">
              <Icons.X className="w-6 h-6" />
            </button>
          </div>

          <div className="space-y-4 overflow-y-auto custom-scrollbar pr-2" style={{ maxHeight: 'calc(100vh - 20rem)' }}>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">Agent Name</label>
                <input type="text" className="w-full bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 focus:outline-none focus:border-[#F472B6]" placeholder="e.g. Database Optimizer" />
              </div>
              <div>
                <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">Base Model</label>
                <select className="w-full bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 focus:outline-none focus:border-[#F472B6]">
                  <option>Claude 3.5 Sonnet</option>
                  <option>GPT-4 Turbo</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">Description</label>
              <textarea className="w-full bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 h-20 focus:outline-none focus:border-[#F472B6] resize-none" placeholder="Brief summary of capabilities..." />
            </div>

            <div>
              <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">System Prompt Template</label>
              <textarea className="w-full bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 h-48 focus:outline-none focus:border-[#F472B6] resize-none font-mono text-xs" placeholder="You are an expert in..." />
            </div>

            <div>
              <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">Allowed Tools</label>
              <div className="flex flex-wrap gap-2">
                {[
                  { name: "Git", selected: true },
                  { name: "Terminal", selected: true },
                  { name: "FileSystem", selected: false },
                  { name: "Browser", selected: true },
                  { name: "Database", selected: false }
                ].map(tool => (
                  <span 
                    key={tool.name} 
                    className={`px-3 py-1 text-xs font-['JetBrains_Mono'] uppercase cursor-pointer transition-colors flex items-center gap-1 ${
                      tool.selected 
                        ? "bg-[#EC4899] text-black" 
                        : "border border-[#EC4899] text-[#EC4899] hover:bg-[#EC4899] hover:text-black"
                    }`}
                  >
                    {tool.selected ? <Icons.Check className="w-3 h-3" /> : <span>+ {tool.name}</span>}
                    {!tool.selected && tool.name}
                    {tool.selected && tool.name}
                  </span>
                ))}
              </div>
            </div>
          </div>

          <div className="flex space-x-4 pt-4 border-t border-[#111111] mt-4 flex-shrink-0">
            <button className="flex-1 py-3 border border-[#F5F5F5] text-[#F5F5F5] font-['JetBrains_Mono'] text-sm uppercase hover:bg-[#F5F5F5] hover:text-black transition-colors">
              Discard
            </button>
            <button className="flex-1 py-3 bg-[#EC4899] text-black font-['JetBrains_Mono'] font-bold text-sm uppercase hover:bg-[#F472B6] shadow-[0_0_15px_#EC4899] transition-all">
              Create Agent
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  const renderSaveVersionModal = () => (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-90 backdrop-blur-sm">
      <div className="bg-[#111111] border border-[#EC4899] w-full max-w-md p-1 clip-path-polygon relative shadow-[0_0_50px_rgba(236,72,153,0.2)]">
        <div className="bg-[#000000] p-6">
          <div className="flex items-center justify-between mb-6">
            <h2 className="font-['JetBrains_Mono'] text-xl text-[#EC4899] uppercase">
              Save Version
            </h2>
          </div>
          <div className="mb-6">
            <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">Changelog Note</label>
            <textarea className="w-full bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 h-24 focus:outline-none focus:border-[#F472B6] resize-none" placeholder="Summary of changes..." />
          </div>
          <div className="flex space-x-4">
            <button className="flex-1 py-3 border border-[#F5F5F5] text-[#F5F5F5] font-['JetBrains_Mono'] text-sm uppercase hover:bg-[#F5F5F5] hover:text-black transition-colors">
              Cancel
            </button>
            <button className="flex-1 py-3 bg-[#EC4899] text-black font-['JetBrains_Mono'] font-bold text-sm uppercase hover:bg-[#F472B6] shadow-[0_0_15px_#EC4899] transition-all">
              Commit
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}

      <main className="flex-1 overflow-hidden">
        <div className="h-full flex">
          {/* Sidebar */}
          <aside className="w-64 border-r border-[#EC4899] bg-[#111111] flex flex-col">
            <div className="p-4 border-b border-[#111111] flex justify-between items-center">
              <h2 className="font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] tracking-widest">
                Active Agents
              </h2>
              <button className="text-[#EC4899] hover:text-[#F472B6]">
                <Icons.Plus className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto custom-scrollbar">
              {renderAgentListItem("Feature Dev Alpha", "1.2.0", true)}
              {renderAgentListItem("Bug Hunter X", "0.9.4", false)}
              {renderAgentListItem("Security Sentinel", "2.1.1", false)}
              {renderAgentListItem("Refactor Bot", "1.0.0", false)}
            </div>
          </aside>

          {/* Editor Area */}
          <div className="flex-1 p-8 overflow-y-auto custom-scrollbar bg-[#000000]">
            <div className="flex justify-between items-start mb-6">
              <div>
                <h1 className="text-3xl font-bold text-[#F5F5F5] mb-1">Feature Dev Alpha</h1>
                <div className="flex items-center space-x-4 text-xs font-['JetBrains_Mono'] text-[#F5F5F5] opacity-50">
                  <span>v1.2.0</span>
                  <span>•</span>
                  <span>Model: Claude 3.5 Sonnet</span>
                  <span>•</span>
                  <span className="text-[#22C55E]">Active</span>
                </div>
              </div>
              <div className="flex space-x-2">
                <button className="flex items-center space-x-2 px-4 py-2 border border-[#EC4899] text-[#F5F5F5] text-xs uppercase hover:bg-[#EC4899] hover:text-black transition-colors">
                  <Icons.Play className="w-3 h-3" />
                  <span>Test Suite</span>
                </button>
                <button className="flex items-center space-x-2 px-4 py-2 bg-[#EC4899] text-black text-xs uppercase font-bold hover:bg-[#F472B6] transition-colors">
                  <Icons.Save className="w-3 h-3" />
                  <span>Save Changes</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
              <div className="space-y-6">
                <div>
                  <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">Description</label>
                  <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-80 leading-relaxed">
                    Specialized in building new features from scratch. Optimized for React, Node.js, and Python. Follows strict SOLID principles and automatically generates unit tests.
                  </p>
                </div>
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899]">System Prompt</label>
                    <button className="text-[#F5F5F5] hover:text-[#EC4899] opacity-50 hover:opacity-100 transition-opacity" title="Expand to full screen">
                      <Icons.Maximize2 className="w-4 h-4" />
                    </button>
                  </div>
                  <textarea className="w-full h-64 bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] text-xs p-4 focus:outline-none focus:border-[#F472B6] resize-none custom-scrollbar">
You are a Senior Software Engineer. Your goal is to implement high-quality, maintainable code based on user requirements.
...
                  </textarea>
                </div>
              </div>
              <div>
                <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">Configuration & Tools</label>
                <div className="border border-[#111111] bg-[#111111] p-4 space-y-4">
                  <div>
                    <div className="text-[10px] uppercase text-[#F5F5F5] opacity-40 mb-2">Temperature</div>
                    <input type="range" className="w-full accent-[#EC4899]" />
                  </div>
                  <div>
                    <div className="text-[10px] uppercase text-[#F5F5F5] opacity-40 mb-2">Allowed Tools</div>
                    <div className="flex flex-wrap gap-2">
                      {["Git", "Terminal", "FileSystem", "Browser"].map(tool => (
                        <span key={tool} className="px-2 py-1 bg-[#000000] border border-[#EC4899] text-[#EC4899] text-[10px] uppercase">
                          {tool}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </main>

      {state === "createAgentModal" && renderCreateAgentModal()}
      {state === "saveVersionNoteModal" && renderSaveVersionModal()}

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

export default AgentManagementScreen;