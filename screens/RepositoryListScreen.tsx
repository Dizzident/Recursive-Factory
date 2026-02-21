import React from "react";
import * as Icons from "lucide-react";

export interface RepositoryListScreenProps {
  state: string;
}

/**
 * States:
 * - default: Default - List of repositories with names, statuses, external links, timestamps.
 */
const RepositoryListScreen: React.FC<RepositoryListScreenProps> = ({ state }) => {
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
            { id: "sessions", label: "SESSIONS" },
            { id: "repos", label: "REPOSITORIES", active: true },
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

  const renderRepoCard = (name: string, lang: string, status: "active" | "deprecated", updated: string) => (
    <div className="border border-[#EC4899] bg-[#111111] p-6 hover:bg-[#1a1a1a] transition-colors group cursor-pointer relative">
      <div className="flex justify-between items-start mb-4">
        <div className="flex items-center space-x-3">
          <Icons.GitBranch className="w-6 h-6 text-[#EC4899]" />
          <h3 className="font-['JetBrains_Mono'] text-lg font-bold text-[#F5F5F5] group-hover:text-[#EC4899] transition-colors">
            {name}
          </h3>
        </div>
        <div className={`px-2 py-1 text-[10px] uppercase font-bold font-['JetBrains_Mono'] ${status === 'active' ? 'bg-[#22C55E] text-black' : 'bg-[#F5F5F5]/20 text-[#F5F5F5] border border-[#F5F5F5]/30'}`}>
          {status}
        </div>
      </div>
      
      <div className="space-y-2 mb-4">
        <div className="flex items-center text-xs text-[#F5F5F5] opacity-60 font-['JetBrains_Mono']">
          <Icons.Cpu className="w-3 h-3 mr-2" />
          <span>{lang}</span>
        </div>
        <div className="flex items-center text-xs text-[#F5F5F5] opacity-60 font-['JetBrains_Mono']">
          <Icons.Clock className="w-3 h-3 mr-2" />
          <span>Updated {updated}</span>
        </div>
      </div>

      <div className="pt-4 border-t border-[#111111] flex items-center justify-between">
        <span className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-40">
          ID: {Math.random().toString(36).substr(2, 6).toUpperCase()}
        </span>
        <div className="flex space-x-2 opacity-60 group-hover:opacity-100 transition-opacity">
          <button className="p-2 bg-[#000000] border border-[#111111] hover:border-[#EC4899] text-[#F5F5F5]">
            <Icons.Github className="w-4 h-4" />
          </button>
          <button className="p-2 bg-[#000000] border border-[#111111] hover:border-[#EC4899] text-[#F5F5F5]">
            <Icons.Terminal className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}
      {renderProjectSubNav()}

      <main className="flex-1 p-6 md:p-10 overflow-y-auto custom-scrollbar">
        <div className="max-w-7xl mx-auto">
          <div className="flex justify-between items-center mb-8">
            <div>
              <h1 className="font-['JetBrains_Mono'] text-3xl font-bold text-[#F5F5F5] mb-2">
                SERVICE_REPOSITORIES
              </h1>
              <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-50">
                Linked codebases for the AUTH_SERVICE_V2 project.
              </p>
            </div>
            <button className="flex items-center space-x-2 border border-[#EC4899] text-[#F5F5F5] px-4 py-2 font-['JetBrains_Mono'] text-sm uppercase hover:bg-[#EC4899] hover:text-black transition-colors">
              <Icons.Plus className="w-4 h-4" />
              <span>Link Repo</span>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {renderRepoCard("auth-service-api", "Node.js / Express", "active", "2 hours ago")}
            {renderRepoCard("auth-frontend", "React / TypeScript", "active", "5 hours ago")}
            {renderRepoCard("user-db-migrations", "SQL / Sequelize", "active", "1 day ago")}
            {renderRepoCard("legacy-auth-wrapper", "PHP", "deprecated", "2 weeks ago")}
            {renderRepoCard("auth-tests", "Jest / Supertest", "active", "3 days ago")}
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

export default RepositoryListScreen;