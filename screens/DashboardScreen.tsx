import React from "react";
import * as Icons from "lucide-react";

export interface DashboardScreenProps {
  state: string;
}

/**
 * States:
 * - default: Default state - Shows welcome message, active project count, running sessions, recent investigations, and quick links.
 */
const DashboardScreen: React.FC<DashboardScreenProps> = ({ state }) => {
  const renderHeader = () => (
    <header className="h-16 border-b border-[#EC4899] bg-[#000000] flex items-center justify-between px-6 relative z-20">
      <div className="flex items-center space-x-8">
        <div className="font-['JetBrains_Mono'] font-bold text-xl text-[#EC4899] tracking-tight">
          <span className="text-[#F5F5F5]">&gt;&gt;</span> RECURSIVE_FACTORY
        </div>
        <nav className="hidden md:flex items-center space-x-6 font-['JetBrains_Mono'] text-sm text-[#F5F5F5]">
          {[
            { icon: Icons.LayoutDashboard, label: "Dashboard", active: true },
            { icon: Icons.FolderKanban, label: "Projects" },
            { icon: Icons.Search, label: "Investigations" },
            { icon: Icons.Zap, label: "Pipeline", admin: true },
            { icon: Icons.Bot, label: "Agents", admin: true },
            { icon: Icons.Shield, label: "Admin", admin: true },
          ].map((item) => (
            <button
              key={item.label}
              className={`flex items-center space-x-2 transition-colors ${
                item.active ? "text-[#EC4899]" : "hover:text-[#EC4899]"
              }`}
            >
              <item.icon className="w-4 h-4" />
              <span className="uppercase">{item.label}</span>
              {item.admin && <span className="text-[10px] text-[#BE185D] ml-1">[ADMIN]</span>}
            </button>
          ))}
        </nav>
      </div>
      <div className="flex items-center space-x-4">
        <div className="hidden sm:flex items-center space-x-2 px-3 py-1 border border-[#EC4899] text-[#EC4899] text-xs font-['JetBrains_Mono'] uppercase bg-[#111111]">
          <Icons.Activity className="w-3 h-3 animate-pulse" />
          <span>System Online</span>
        </div>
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

  const renderStatCard = (title: string, value: string, Icon: any, color: string) => (
    <div className="border border-[#EC4899] bg-[#111111] p-6 clip-path-polygon hover:bg-[#1a1a1a] transition-colors group">
      <div className="flex items-start justify-between mb-4">
        <div className={`p-2 border ${color} bg-[#000000]`}>
          <Icon className={`w-6 h-6 ${color.replace('border-', 'text-')}`} />
        </div>
        <Icons.ArrowUpRight className="w-4 h-4 text-[#F5F5F5] opacity-30 group-hover:opacity-100" />
      </div>
      <div className="font-['JetBrains_Mono'] text-4xl font-bold text-[#F5F5F5] mb-2">
        {value}
      </div>
      <div className="font-['JetBrains_Mono'] text-xs uppercase tracking-widest text-[#F5F5F5] opacity-60">
        {title}
      </div>
    </div>
  );

  const renderRunningSessionRow = () => (
    <div className="flex items-center justify-between p-4 border-b border-[#111111] hover:bg-[#0a0a0a] transition-colors cursor-pointer group">
      <div className="flex items-center space-x-4">
        <div className="w-2 h-2 rounded-full bg-[#22C55E] animate-pulse" />
        <div>
          <div className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] group-hover:text-[#EC4899] transition-colors">
            Feature: Payment Gateway Integration
          </div>
          <div className="font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-50">
            Project: E-Commerce_Core • Agent: Backend_Specialist
          </div>
        </div>
      </div>
      <div className="text-right">
        <div className="font-['JetBrains_Mono'] text-xs text-[#22C55E] uppercase">Executing</div>
        <div className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-40">00:14:22</div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}

      <main className="flex-1 p-6 md:p-10 overflow-y-auto custom-scrollbar">
        {/* Welcome Section */}
        <div className="mb-10">
          <h1 className="font-['JetBrains_Mono'] text-3xl font-bold text-[#F5F5F5] mb-2">
            WELCOME_BACK, COMMANDER.
          </h1>
          <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-50">
            System diagnostics nominal. 3 active agents ready for deployment.
          </p>
        </div>

        {/* Stats Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 mb-10">
          {renderStatCard("Active Projects", "007", Icons.FolderKanban, "border-[#EC4899]")}
          {renderStatCard("Running Sessions", "002", Icons.Activity, "border-[#22C55E] text-[#22C55E]")}
          {renderStatCard("Pending Approvals", "001", Icons.AlertTriangle, "border-[#F59E0B] text-[#F59E0B]")}
          {renderStatCard("Total Repositories", "042", Icons.Database, "border-[#3B82F6] text-[#3B82F6]")}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* Running Sessions */}
          <div className="lg:col-span-2 border border-[#EC4899] bg-[#111111] p-6 clip-path-polygon">
            <div className="flex items-center justify-between mb-6">
              <h2 className="font-['JetBrains_Mono'] text-lg text-[#EC4899] uppercase flex items-center">
                <Icons.Activity className="w-5 h-5 mr-2" />
                Active Sessions
              </h2>
              <button className="text-xs text-[#F5F5F5] opacity-50 hover:opacity-100 hover:text-[#EC4899] font-['JetBrains_Mono'] uppercase">
                View All
              </button>
            </div>
            
            <div className="space-y-2">
              {renderRunningSessionRow()}
              {renderRunningSessionRow()}
            </div>
          </div>

          {/* Quick Actions */}
          <div className="border border-[#EC4899] bg-[#111111] p-6 clip-path-polygon">
            <h2 className="font-['JetBrains_Mono'] text-lg text-[#EC4899] uppercase mb-6 flex items-center">
              <Icons.Zap className="w-5 h-5 mr-2" />
              Quick Actions
            </h2>
            <div className="space-y-3">
              <button className="w-full flex items-center justify-between p-4 bg-[#000000] border border-[#111111] hover:border-[#EC4899] transition-colors group">
                <div className="flex items-center space-x-3">
                  <Icons.Plus className="w-4 h-4 text-[#22C55E]" />
                  <span className="font-['JetBrains_Mono'] text-sm">New Project</span>
                </div>
                <Icons.ArrowRight className="w-4 h-4 opacity-0 group-hover:opacity-100 text-[#EC4899]" />
              </button>
              <button className="w-full flex items-center justify-between p-4 bg-[#000000] border border-[#111111] hover:border-[#EC4899] transition-colors group">
                <div className="flex items-center space-x-3">
                  <Icons.Terminal className="w-4 h-4 text-[#EC4899]" />
                  <span className="font-['JetBrains_Mono'] text-sm">Start Session</span>
                </div>
                <Icons.ArrowRight className="w-4 h-4 opacity-0 group-hover:opacity-100 text-[#EC4899]" />
              </button>
              <button className="w-full flex items-center justify-between p-4 bg-[#000000] border border-[#111111] hover:border-[#EC4899] transition-colors group">
                <div className="flex items-center space-x-3">
                  <Icons.Search className="w-4 h-4 text-[#3B82F6]" />
                  <span className="font-['JetBrains_Mono'] text-sm">Investigation</span>
                </div>
                <Icons.ArrowRight className="w-4 h-4 opacity-0 group-hover:opacity-100 text-[#EC4899]" />
              </button>
            </div>
          </div>
        </div>

        {/* Recent Investigations */}
        <div className="mt-8 border border-[#EC4899] bg-[#111111] p-6 clip-path-polygon">
            <h2 className="font-['JetBrains_Mono'] text-lg text-[#EC4899] uppercase mb-6 flex items-center">
            <Icons.Search className="w-5 h-5 mr-2" />
            Recent Investigations
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[1, 2, 3].map((i) => (
              <div key={i} className="p-4 bg-[#000000] border border-[#111111] hover:border-[#3B82F6] transition-colors cursor-pointer">
                <div className="font-['JetBrains_Mono'] text-xs text-[#3B82F6] mb-1">SECURITY_AUDIT</div>
                <div className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] mb-2">
                  Dependency Vulnerability Scan
                </div>
                <div className="flex justify-between items-center">
                  <span className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-40">2h ago</span>
                  <Icons.CheckCircle className="w-3 h-3 text-[#22C55E]" />
                </div>
              </div>
            ))}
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

export default DashboardScreen;