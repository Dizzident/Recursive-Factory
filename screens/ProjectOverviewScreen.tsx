import React from "react";
import * as Icons from "lucide-react";

export interface ProjectOverviewScreenProps {
  state: string;
}

/**
 * States:
 * - default: Default - Project header, stats, action buttons, recent sessions, documentation updates.
 */
const ProjectOverviewScreen: React.FC<ProjectOverviewScreenProps> = ({ state }) => {
  const renderProjectSubNav = () => (
    <nav className="border-b border-[#EC4899] bg-[#111111]">
      <div className="flex items-center justify-between px-6 py-3">
        <div className="flex items-center space-x-8">
          {[
            { id: "overview", label: "OVERVIEW", active: true },
            { id: "sessions", label: "SESSIONS" },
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
        <div className="flex items-center space-x-2">
          <Icons.Github className="w-4 h-4 text-[#F5F5F5] hover:text-[#EC4899]" />
          <span className="font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-70">github.com/factory/auth-v2</span>
        </div>
      </div>
    </nav>
  );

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

  const renderStatBox = (label: string, value: string | number, sub: string, color: string) => (
    <div className="border border-[#EC4899] bg-[#111111] p-4 flex-1 min-w-[140px]">
      <div className="text-[10px] uppercase text-[#F5F5F5] opacity-50 mb-1 font-['JetBrains_Mono']">{label}</div>
      <div className={`text-2xl font-bold font-['JetBrains_Mono'] ${color} mb-1`}>{value}</div>
      <div className="text-[10px] uppercase text-[#F5F5F5] opacity-40 font-['JetBrains_Mono']">{sub}</div>
    </div>
  );

  const renderRecentActivityItem = (type: "session" | "doc", title: string, time: string) => (
    <div className="flex items-start space-x-3 p-3 border-b border-[#111111] hover:bg-[#0a0a0a] transition-colors cursor-pointer">
      <div className={`mt-1 ${type === 'session' ? 'text-[#22C55E]' : 'text-[#3B82F6]'}`}>
        {type === "session" ? <Icons.Terminal className="w-4 h-4" /> : <Icons.FileText className="w-4 h-4" />}
      </div>
      <div className="flex-1 min-w-0">
        <div className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] truncate">{title}</div>
        <div className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-40">{time}</div>
      </div>
    </div>
  );

  const renderArchitectureDiagram = () => (
    <div className="bg-[#000000] p-6 border border-[#111111] relative overflow-hidden">
      <svg viewBox="0 0 500 180" className="w-full h-full">
        {/* Connection lines */}
        <line x1="250" y1="30" x2="80" y2="80" stroke="#EC4899" strokeWidth="1" opacity="0.5" />
        <line x1="250" y1="30" x2="170" y2="80" stroke="#EC4899" strokeWidth="1" opacity="0.5" />
        <line x1="250" y1="30" x2="260" y2="80" stroke="#EC4899" strokeWidth="1" opacity="0.5" />
        <line x1="250" y1="30" x2="350" y2="80" stroke="#EC4899" strokeWidth="1" opacity="0.5" />
        <line x1="250" y1="30" x2="420" y2="80" stroke="#EC4899" strokeWidth="1" opacity="0.5" />
        
        <line x1="80" y1="110" x2="170" y2="130" stroke="#EC4899" strokeWidth="1" opacity="0.3" />
        <line x1="260" y1="110" x2="350" y2="130" stroke="#EC4899" strokeWidth="1" opacity="0.3" />
        
        {/* Main Hub */}
        <rect x="210" y="10" width="80" height="20" rx="2" fill="#EC4899" opacity="0.2" stroke="#EC4899" strokeWidth="1" />
        <text x="250" y="24" textAnchor="middle" fill="#EC4899" className="font-['JetBrains_Mono'] text-[8px]">AUTH_CORE</text>
        
        {/* Repo nodes - Row 1 */}
        <rect x="50" y="80" width="60" height="30" rx="2" fill="#111111" stroke="#22C55E" strokeWidth="1" />
        <text x="80" y="99" textAnchor="middle" fill="#22C55E" className="font-['JetBrains_Mono'] text-[7px]">USER-SVC</text>
        
        <rect x="140" y="80" width="60" height="30" rx="2" fill="#111111" stroke="#22C55E" strokeWidth="1" />
        <text x="170" y="99" textAnchor="middle" fill="#22C55E" className="font-['JetBrains_Mono'] text-[7px]">TOKEN-SVC</text>
        
        <rect x="230" y="80" width="60" height="30" rx="2" fill="#111111" stroke="#22C55E" strokeWidth="1" />
        <text x="260" y="99" textAnchor="middle" fill="#22C55E" className="font-['JetBrains_Mono'] text-[7px]">OAUTH-SVC</text>
        
        <rect x="320" y="80" width="60" height="30" rx="2" fill="#111111" stroke="#22C55E" strokeWidth="1" />
        <text x="350" y="99" textAnchor="middle" fill="#22C55E" className="font-['JetBrains_Mono'] text-[7px]">SESSION-SVC</text>
        
        <rect x="390" y="80" width="60" height="30" rx="2" fill="#111111" stroke="#22C55E" strokeWidth="1" />
        <text x="420" y="99" textAnchor="middle" fill="#22C55E" className="font-['JetBrains_Mono'] text-[7px]">2FA-SVC</text>
        
        {/* Repo nodes - Row 2 */}
        <rect x="140" y="130" width="60" height="30" rx="2" fill="#111111" stroke="#3B82F6" strokeWidth="1" />
        <text x="170" y="149" textAnchor="middle" fill="#3B82F6" className="font-['JetBrains_Mono'] text-[7px]">JWT-LIB</text>
        
        <rect x="320" y="130" width="60" height="30" rx="2" fill="#111111" stroke="#3B82F6" strokeWidth="1" />
        <text x="350" y="149" textAnchor="middle" fill="#3B82F6" className="font-['JetBrains_Mono'] text-[7px]">CRYPTO-LIB</text>
        
        {/* Legend */}
        <rect x="30" y="165" width="8" height="8" fill="#22C55E" opacity="0.3" stroke="#22C55E" strokeWidth="1" />
        <text x="44" y="172" fill="#F5F5F5" className="font-['JetBrains_Mono'] text-[7px]" opacity="0.5">SERVICES</text>
        
        <rect x="100" y="165" width="8" height="8" fill="#3B82F6" opacity="0.3" stroke="#3B82F6" strokeWidth="1" />
        <text x="114" y="172" fill="#F5F5F5" className="font-['JetBrains_Mono'] text-[7px]" opacity="0.5">LIBRARIES</text>
      </svg>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}
      {renderProjectSubNav()}

      <main className="flex-1 p-6 md:p-10 overflow-y-auto custom-scrollbar">
        <div className="flex flex-col lg:flex-row justify-between items-start lg:items-end mb-8 gap-6">
          <div>
            <div className="flex items-center space-x-2 mb-2">
              <span className="text-[10px] uppercase bg-[#22C55E] text-black px-2 py-0.5 font-bold">Active</span>
              <span className="font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-50">ID: PRJ-8821</span>
            </div>
            <h1 className="font-['JetBrains_Mono'] text-4xl font-bold text-[#F5F5F5] mb-2">
              AUTH_SERVICE_V2
            </h1>
            <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-60 max-w-2xl">
              Next-generation authentication platform providing centralized identity management, OAuth 2.0 flows, and JWT validation for all microservices.
            </p>
          </div>
          <div className="flex space-x-3 shrink-0">
            <button className="flex items-center space-x-2 border border-[#EC4899] text-[#F5F5F5] px-4 py-2 font-['JetBrains_Mono'] text-sm uppercase hover:bg-[#EC4899] hover:text-black transition-colors">
              <Icons.Search className="w-4 h-4" />
              <span>Investigate</span>
            </button>
            <button className="flex items-center space-x-2 bg-[#EC4899] text-black px-4 py-2 font-['JetBrains_Mono'] font-bold text-sm uppercase hover:bg-[#F472B6] transition-colors shadow-[0_0_15px_#EC4899]">
              <Icons.Play className="w-4 h-4" />
              <span>Start Session</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-8">
          {renderStatBox("Repositories", 8, "Active", "text-[#F5F5F5]")}
          {renderStatBox("Sessions", 42, "Total", "text-[#F5F5F5]")}
          {renderStatBox("Agents", 3, "Deployed", "text-[#EC4899]")}
          {renderStatBox("Uptime", "99.9%", "Last 30d", "text-[#22C55E]")}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2">
            <div className="border border-[#EC4899] bg-[#111111] p-6 h-full">
              <h3 className="font-['JetBrains_Mono'] text-lg text-[#EC4899] uppercase mb-4 flex items-center">
                <Icons.Activity className="w-5 h-5 mr-2" />
                System Architecture
              </h3>
              {renderArchitectureDiagram()}
            </div>
          </div>

          <div className="border border-[#EC4899] bg-[#111111] p-6 h-full">
            <h3 className="font-['JetBrains_Mono'] text-lg text-[#EC4899] uppercase mb-4 flex items-center">
              <Icons.Clock className="w-5 h-5 mr-2" />
              Recent Activity
            </h3>
            <div className="space-y-1">
              {renderRecentActivityItem("session", "Feature: Add 2FA Support", "10 mins ago")}
              {renderRecentActivityItem("doc", "Updated API_Reference.md", "1 hour ago")}
              {renderRecentActivityItem("session", "Bugfix: Token Expiry", "3 hours ago")}
              {renderRecentActivityItem("doc", "Created Deployment_Guide.md", "Yesterday")}
              {renderRecentActivityItem("session", "Security Audit", "2 days ago")}
              {renderRecentActivityItem("doc", "Updated Architecture_Diagram.md", "2 days ago")}
            </div>
          </div>
        </div>
      </main>

      <footer className="h-8 border-t border-[#EC4899] bg-[#111111] flex items-center justify-between px-4 font-['JetBrains_Mono'] text-xs shrink-0">
        <div className="flex items-center text-[#22C55E]">
          <Icons.Circle className="w-2 h-2 mr-2 fill-current" />
          FACTORY::ONLINE
        </div>
        <div className="text-[#F5F5F5] opacity-50">
          LAT: 12ms | MEM: 128MB | V: 2.4.1
        </div>
      </footer>

      <style>{`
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

export default ProjectOverviewScreen;