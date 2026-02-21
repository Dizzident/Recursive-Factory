import React from "react";
import * as Icons from "lucide-react";

export interface ProjectListScreenProps {
  state: string;
}

/**
 * States:
 * - default: Default - List of projects with details and "Create New Project" button.
 * - createProjectModal: Modal open with inputs for project name, description, GitHub org, and permissions.
 */
const ProjectListScreen: React.FC<ProjectListScreenProps> = ({ state }) => {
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

  const renderProjectCard = (name: string, desc: string, status: "active" | "archived") => (
    <div className="border border-[#EC4899] bg-[#111111] p-6 pt-8 pr-8 clip-path-polygon hover:bg-[#1a1a1a] transition-colors cursor-pointer group relative overflow-hidden">
      <div className="absolute top-0 right-0 p-3 opacity-10 group-hover:opacity-100 transition-opacity">
        <Icons.ArrowUpRight className="w-6 h-6 text-[#EC4899]" />
      </div>
      <div className="flex justify-between items-start mb-4">
        <div className={`px-2 py-1 text-[10px] uppercase font-bold font-['JetBrains_Mono'] ${status === 'active' ? 'bg-[#22C55E] text-black' : 'bg-[#F59E0B] text-black'}`}>
          {status}
        </div>
        <Icons.MoreHorizontal className="w-4 h-4 text-[#F5F5F5] opacity-50" />
      </div>
      <h3 className="font-['JetBrains_Mono'] text-xl font-bold text-[#F5F5F5] mb-2 group-hover:text-[#EC4899] transition-colors">
        {name}
      </h3>
      <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-60 mb-4 line-clamp-2">
        {desc}
      </p>
      <div className="flex items-center space-x-4 text-xs text-[#F5F5F5] opacity-40 font-['JetBrains_Mono']">
        <div className="flex items-center">
          <Icons.GitBranch className="w-3 h-3 mr-1" />
          12 Repos
        </div>
        <div className="flex items-center">
          <Icons.Activity className="w-3 h-3 mr-1" />
          4 Sessions
        </div>
      </div>
    </div>
  );

  const renderCreateProjectModal = () => (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-90 backdrop-blur-sm">
      <div className="bg-[#111111] border border-[#EC4899] w-full max-w-lg p-1 clip-path-polygon relative shadow-[0_0_50px_rgba(236,72,153,0.2)]">
        <div className="bg-[#000000] p-6">
          <div className="flex items-center justify-between mb-6">
            <h2 className="font-['JetBrains_Mono'] text-xl text-[#EC4899] uppercase">
              Initialize New Project
            </h2>
            <button className="text-[#F5F5F5] hover:text-[#EC4899]">
              <Icons.X className="w-6 h-6" />
            </button>
          </div>

          <div className="space-y-6">
            <div>
              <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">
                Project Designation
              </label>
              <input
                type="text"
                className="w-full bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 focus:outline-none focus:border-[#F472B6]"
                placeholder="e.g. Project Omega"
              />
            </div>

            <div>
              <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">
                Description
              </label>
              <textarea
                className="w-full bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 h-24 focus:outline-none focus:border-[#F472B6] resize-none"
                placeholder="Brief overview of objectives..."
              />
            </div>

            <div>
              <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">
                GitHub Organization
              </label>
              <div className="relative">
                <select className="w-full bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 appearance-none focus:outline-none focus:border-[#F472B6]">
                  <option>AcmeCorp</option>
                  <option>Personal</option>
                  <option>OpenSource</option>
                </select>
                <Icons.ChevronDown className="absolute right-3 top-3.5 w-4 h-4 text-[#EC4899] pointer-events-none" />
              </div>
            </div>

            <div className="flex items-center space-x-3">
              <div className="w-5 h-5 border-2 border-[#EC4899] bg-[#000000] flex items-center justify-center cursor-pointer hover:bg-[#EC4899] hover:border-[#F472B6] transition-all group">
                <Icons.Check className="w-3 h-3 text-transparent group-hover:text-black" />
              </div>
              <span className="font-['JetBrains_Mono'] text-xs text-[#F5F5F5] cursor-pointer hover:text-[#EC4899] transition-colors">
                Grant Recursive Factory write access to repositories
              </span>
            </div>

            <div className="flex space-x-4 pt-4 border-t border-[#111111]">
              <button className="flex-1 py-3 border border-[#F5F5F5] text-[#F5F5F5] font-['JetBrains_Mono'] text-sm uppercase hover:bg-[#F5F5F5] hover:text-black transition-colors">
                Abort
              </button>
              <button className="flex-1 py-3 bg-[#EC4899] text-black font-['JetBrains_Mono'] font-bold text-sm uppercase hover:bg-[#F472B6] shadow-[0_0_15px_#EC4899] transition-all">
                Initialize
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}

      <main className="flex-1 p-6 md:p-10 overflow-y-auto custom-scrollbar">
        <div className="flex flex-col md:flex-row md:justify-start items-start md:items-center mb-10 gap-6">
          <div>
            <h1 className="font-['JetBrains_Mono'] text-3xl font-bold text-[#F5F5F5] mb-2">
              PROJECT_REGISTRY
            </h1>
            <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-50">
              Managing 7 active development environments.
            </p>
          </div>
          <button className="flex items-center space-x-2 bg-[#EC4899] text-black px-6 py-3 font-['JetBrains_Mono'] font-bold text-sm uppercase hover:bg-[#F472B6] transition-colors clip-path-polygon">
            <Icons.Plus className="w-4 h-4" />
            <span>New Project</span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {renderProjectCard("Auth Service V2", "Centralized authentication microservice handling OAuth and JWT flows.", "active")}
          {renderProjectCard("Frontend Monorepo", "React dashboard and customer portal applications.", "active")}
          {renderProjectCard("Payment Gateway", "Integration layer for Stripe and PayPal processing.", "active")}
          {renderProjectCard("Legacy Migration", "Migrating legacy PHP backend to Node.js microservices.", "archived")}
          {renderProjectCard("Data Pipeline", "ETL processes for analytics and reporting infrastructure.", "active")}
        </div>
      </main>

      {state === "createProjectModal" && renderCreateProjectModal()}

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

export default ProjectListScreen;