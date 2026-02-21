import React from "react";
import * as Icons from "lucide-react";

export interface ImprovementPipelineQueueScreenProps {
  state: string;
}

/**
 * States:
 * - default: Default - Filter tabs and list of improvement tasks with source, type, description, status.
 * - detailViewExpanded: Task selected - Detail view expanded showing full reflection text, proposed changes, Approve/Reject buttons.
 */
const ImprovementPipelineQueueScreen: React.FC<ImprovementPipelineQueueScreenProps> = ({ state }) => {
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
            { icon: Icons.Zap, label: "Pipeline", active: true },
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

  const renderTaskCard = (title: string, type: "scaffolding" | "application", status: string, expanded: boolean) => (
    <div
      className={`border ${expanded ? 'border-[#EC4899] bg-[#111111]' : 'border-[#111111] bg-[#000000]'} p-4 clip-path-polygon cursor-pointer transition-all hover:border-[#EC4899]`}
    >
      <div className="flex justify-between items-start mb-2">
        <div className="flex items-center space-x-3">
          <div className={`w-2 h-2 rounded-full ${
            status === 'queued' ? 'bg-[#F59E0B]' : 
            status === 'testing' ? 'bg-[#3B82F6]' : 
            status === 'rejected' ? 'bg-[#EF4444]' : 
            'bg-[#22C55E]'
          }`} />
          <h3 className={`font-['JetBrains_Mono'] text-sm font-bold ${expanded ? 'text-[#EC4899]' : 'text-[#F5F5F5]'}`}>
            {title}
          </h3>
        </div>
        <span className={`px-2 py-1 text-[10px] uppercase font-bold font-['JetBrains_Mono'] ${type === 'scaffolding' ? 'bg-[#F5F5F5] text-black' : 'bg-[#3B82F6] text-white'}`}>
          {type}
        </span>
      </div>
      <div className="flex justify-between items-center font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-50">
        <span>Source: Session #8821</span>
        <span className="uppercase">{status}</span>
      </div>
    </div>
  );

  const renderDetailView = () => (
    <div className="border border-[#EC4899] bg-[#000000] p-8 mt-6 clip-path-polygon relative">
      <div className="absolute top-0 left-0 w-full h-1 bg-[#EC4899]" />
      <div className="flex justify-between items-start mb-6">
        <div>
          <h2 className="font-['JetBrains_Mono'] text-xl text-[#EC4899] uppercase mb-2">Improve Error Logging Strategy</h2>
          <div className="flex items-center space-x-4 font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-50">
            <span>Type: Scaffolding Update</span>
            <span>•</span>
            <span>Target: Feature Dev Agent</span>
            <span>•</span>
            <span>Status: Queued</span>
          </div>
        </div>
        <button className="text-[#F5F5F5] hover:text-[#EC4899]">
          <Icons.X className="w-6 h-6" />
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 mb-8">
        <div>
          <h3 className="font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-4 border-b border-[#111111] pb-2">Reflection Source</h3>
          <div className="bg-[#111111] p-4 font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-80 leading-relaxed">
            "The agent failed to catch a database connection timeout in the last session. Adding a specific instruction to wrap all DB calls in try-catch blocks with exponential backoff retry logic would improve stability."
          </div>
        </div>
        <div>
          <h3 className="font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-4 border-b border-[#111111] pb-2">Proposed Changes</h3>
          <div className="bg-[#111111] p-4 font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-80 leading-relaxed custom-scrollbar h-56 overflow-y-auto">
            Update the 'Database Operations' section of the System Prompt to include:
            <br/><br/>
            1. Always use async/await with try-catch.
            <br/>
            2. Implement circuit breaker pattern for external services.
            <br/>
            3. Log errors to centralized logging service (Sentry/CloudWatch).
          </div>
        </div>
      </div>

      <div className="flex space-x-4 pt-4 border-t border-[#111111]">
        <button className="flex-1 py-3 border border-[#EF4444] text-[#EF4444] font-['JetBrains_Mono'] text-sm uppercase hover:bg-[#EF4444] hover:text-black transition-colors flex items-center justify-center">
          <Icons.XCircle className="w-4 h-4 mr-2" />
          Reject Improvement
        </button>
        <button className="flex-1 py-3 bg-[#22C55E] text-black font-['JetBrains_Mono'] font-bold text-sm uppercase hover:bg-[#4ADE80] shadow-[0_0_15px_#22C55E] transition-all flex items-center justify-center">
          <Icons.CheckCircle className="w-4 h-4 mr-2" />
          Approve & Deploy
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}

      <main className="flex-1 p-6 md:p-10 overflow-y-auto custom-scrollbar">
        <div className="max-w-6xl mx-auto">
          <div className="flex flex-col md:flex-row justify-between items-start md:items-center mb-8 gap-4">
            <div>
              <h1 className="font-['JetBrains_Mono'] text-3xl font-bold text-[#F5F5F5] mb-2">
                SELF_REFLECTION_PIPELINE
              </h1>
              <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-50">
                Review and deploy autonomous system improvements.
              </p>
            </div>
            <div className="flex space-x-2">
              <button className="px-4 py-2 bg-[#EC4899] text-black font-['JetBrains_Mono'] text-xs uppercase font-bold">All</button>
              <button className="px-4 py-2 border border-[#111111] text-[#F5F5F5] font-['JetBrains_Mono'] text-xs uppercase hover:border-[#EC4899]">Queued</button>
              <button className="px-4 py-2 border border-[#111111] text-[#F5F5F5] font-['JetBrains_Mono'] text-xs uppercase hover:border-[#EC4899]">Approved</button>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
            <div className="lg:col-span-1 space-y-4">
              {renderTaskCard("Improve Error Logging", "scaffolding", "queued", state === "detailViewExpanded")}
              {renderTaskCard("Update Docker Config", "application", "testing", false)}
              {renderTaskCard("Add ESLint Rules", "scaffolding", "approved", false)}
              {renderTaskCard("Optimize Queries", "application", "rejected", false)}
            </div>

            <div className="lg:col-span-2">
              {state === "detailViewExpanded" && renderDetailView()}
              {state === "default" && (
                <div className="border border-dashed border-[#EC4899] bg-[#111111] bg-opacity-50 p-12 flex flex-col items-center justify-center text-center min-h-[500px]">
                  <Icons.Wrench className="w-12 h-12 text-[#EC4899] mb-4 opacity-50" />
                  <h3 className="font-['JetBrains_Mono'] text-xl text-[#F5F5F5] mb-2">Select a Task</h3>
                  <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-50">
                    Choose an improvement task from the list to view details and approve deployment.
                  </p>
                </div>
              )}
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

export default ImprovementPipelineQueueScreen;