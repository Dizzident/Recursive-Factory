import React from "react";
import * as Icons from "lucide-react";

export interface ProjectSessionsListScreenProps {
  state: string;
}

/**
 * States:
 * - default: Default - List of all sessions for project with default filters.
 */
const ProjectSessionsListScreen: React.FC<ProjectSessionsListScreenProps> = ({ state }) => {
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

  const renderSessionRow = (id: string, title: string, agent: string, status: "completed" | "failed" | "executing", date: string) => {
    let statusColor = "text-[#F5F5F5]";
    let StatusIcon = Icons.Circle;
    
    if (status === "completed") { statusColor = "text-[#22C55E]"; StatusIcon = Icons.CheckCircle; }
    if (status === "failed") { statusColor = "text-[#EF4444]"; StatusIcon = Icons.XCircle; }
    if (status === "executing") { statusColor = "text-[#F59E0B]"; StatusIcon = Icons.Activity; }

    return (
      <div className="flex items-center justify-between p-4 border-b border-[#111111] hover:bg-[#0a0a0a] transition-colors cursor-pointer group">
        <div className="flex items-center space-x-4 flex-1 min-w-0">
          <StatusIcon className={`w-5 h-5 ${statusColor} flex-shrink-0`} />
          <div className="min-w-0">
            <div className="font-['JetBrains_Mono'] text-sm font-bold text-[#F5F5F5] group-hover:text-[#EC4899] transition-colors truncate">
              {title}
            </div>
            <div className="font-['JetBrains_Mono'] text-[10px] text-[#9CA3AF]">
              {id} • Agent: {agent}
            </div>
          </div>
        </div>
        <div className="flex items-center space-x-6 ml-4">
          <div className="text-right flex-shrink-0">
            <div className={`font-['JetBrains_Mono'] text-xs uppercase ${statusColor} mb-1`}>{status}</div>
            <div className="font-['JetBrains_Mono'] text-[10px] text-[#9CA3AF]">{date}</div>
          </div>
          <Icons.ChevronRight className="w-4 h-4 text-[#EC4899] opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0" />
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}
      {renderProjectSubNav()}

      <main className="flex-1 p-6 md:p-10 overflow-y-auto custom-scrollbar">
        <div className="max-w-6xl mx-auto">
          <div className="flex flex-col md:flex-row justify-between items-start md:items-end mb-8 gap-4">
            <div>
              <h1 className="font-['JetBrains_Mono'] text-3xl font-bold text-[#F5F5F5] mb-2">
                SESSION_HISTORY
              </h1>
              <p className="font-['JetBrains_Mono'] text-sm text-[#9CA3AF]">
                Audit log of all autonomous development cycles for AUTH_SERVICE_V2.
              </p>
            </div>
          </div>

          <div className="border border-[#EC4899] bg-[#111111] clip-path-polygon overflow-hidden">
            <div className="p-4 border-b border-[#111111] bg-[#000000] flex space-x-4 overflow-x-auto">
              {["All", "Completed", "Failed", "Running"].map((filter) => (
                <button
                  key={filter}
                  className={`px-3 py-1 text-[10px] uppercase font-bold font-['JetBrains_Mono'] border transition-colors whitespace-nowrap ${
                    filter === "All"
                      ? "border-[#EC4899] bg-[#EC4899] text-black"
                      : "border-[#111111] text-[#F5F5F5] hover:border-[#EC4899]"
                  }`}
                >
                  {filter}
                </button>
              ))}
            </div>
            
            <div>
              {renderSessionRow("SES-8821", "Feature: Add 2FA Support", "Feature Dev Alpha", "executing", "2 mins ago")}
              {renderSessionRow("SES-8820", "Bugfix: Token Refresh Logic", "Bug Hunter X", "completed", "4 hours ago")}
              {renderSessionRow("SES-8819", "Refactor: DB Connection Pool", "Refactor Bot", "completed", "Yesterday")}
              {renderSessionRow("SES-8818", "Feature: Social Login", "Feature Dev Alpha", "failed", "2 days ago")}
              {renderSessionRow("SES-8817", "Security Audit", "Security Sentinel", "completed", "3 days ago")}
              {renderSessionRow("SES-8816", "Initial Setup", "Feature Dev Alpha", "completed", "1 week ago")}
            </div>
          </div>
        </div>
      </main>

      <footer className="h-8 border-t border-[#EC4899] bg-[#111111] flex items-center justify-between px-4 font-['JetBrains_Mono'] text-xs flex-shrink-0">
        <div className="flex items-center text-[#22C55E]">
          <Icons.Circle className="w-2 h-2 mr-2 fill-current" />
          FACTORY::ONLINE
        </div>
        <div className="text-[#F5F5F5] opacity-70">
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

export default ProjectSessionsListScreen;