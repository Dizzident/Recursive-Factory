import React from "react";
import * as Icons from "lucide-react";

export interface ServiceRepositoryDetailScreenProps {
  state: string;
}

/**
 * States:
 * - overview: Overview Tab - Description and file/code statistics.
 * - sessions: Sessions Tab - List of session touchpoints with IDs, dates, change summaries.
 */
const ServiceRepositoryDetailScreen: React.FC<ServiceRepositoryDetailScreenProps> = ({ state }) => {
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
    <nav className="border-b border-[#222222] bg-[#0a0a0a]">
      <div className="flex items-center justify-between px-6 py-2">
        <div className="flex items-center space-x-6">
          {[
            { id: "overview", label: "Overview" },
            { id: "sessions", label: "Sessions" },
            { id: "repos", label: "Repositories", active: true },
            { id: "docs", label: "Documentation" },
          ].map((item) => (
            <button
              key={item.id}
              className={`font-['JetBrains_Mono'] text-xs uppercase tracking-wider relative transition-colors duration-200 ${
                item.active ? "text-[#EC4899]" : "text-[#F5F5F5] opacity-50 hover:opacity-100 hover:text-[#EC4899]"
              }`}
            >
              {item.label}
              {item.active && (
                <div className="absolute bottom-[-9px] left-0 w-full h-[1px] bg-[#EC4899]" />
              )}
            </button>
          ))}
        </div>
      </div>
    </nav>
  );

  const renderBreadcrumbs = () => (
    <div className="px-6 md:px-10 py-4 border-b border-[#111111] bg-[#000000] flex items-center space-x-2 font-['JetBrains_Mono'] text-xs">
      <span className="text-[#F5F5F5] opacity-70 hover:opacity-100 cursor-pointer">Projects</span>
      <span className="text-[#EC4899]">/</span>
      <span className="text-[#F5F5F5] opacity-70 hover:opacity-100 cursor-pointer">AUTH_SERVICE_V2</span>
      <span className="text-[#EC4899]">/</span>
      <span className="text-[#EC4899] font-bold">auth-service-api</span>
    </div>
  );

  const renderStatBox = (label: string, value: string) => (
    <div className="border border-[#EC4899] bg-[#000000] p-4 clip-path-polygon">
      <div className="text-[10px] uppercase text-[#F5F5F5] opacity-50 mb-1 font-['JetBrains_Mono']">{label}</div>
      <div className="text-xl font-bold font-['JetBrains_Mono'] text-[#EC4899]">{value}</div>
    </div>
  );

  const renderSessionTouchpoint = (id: string, summary: string, date: string) => (
    <div className="flex items-start space-x-4 p-4 border-b border-[#111111] hover:bg-[#0a0a0a] transition-colors cursor-pointer group">
      <div className="flex-shrink-0 w-12 h-12 bg-[#111111] border border-[#EC4899] flex items-center justify-center text-[#EC4899] font-['JetBrains_Mono'] font-bold text-xs">
        {id.substring(id.length - 2)}
      </div>
      <div className="flex-1">
        <div className="flex justify-between items-start mb-1">
          <span className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] font-bold group-hover:text-[#EC4899]">
            {summary}
          </span>
          <span className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-40">{date}</span>
        </div>
        <div className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-50">
          Session ID: {id}
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}
      {renderProjectSubNav()}
      {renderBreadcrumbs()}

      <main className="flex-1 p-6 md:p-10 overflow-y-auto custom-scrollbar">
        <div className="max-w-6xl mx-auto grid grid-cols-1 lg:grid-cols-3 gap-8">
          <div className="lg:col-span-2">
          <div className="flex flex-col md:flex-row justify-between items-start md:items-end mb-8 gap-4">
            <div>
              <h1 className="font-['JetBrains_Mono'] text-3xl font-bold text-[#F5F5F5] mb-2">
                auth-service-api
              </h1>
              <div className="flex items-center space-x-4 font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-60">
                <span className="flex items-center"><Icons.Github className="w-3 h-3 mr-1" /> github.com/factory/auth-service-api</span>
                <span>•</span>
                <span className="px-2 py-0.5 border border-[#22C55E] text-[#22C55E]">Active</span>
              </div>
            </div>
            <div className="flex space-x-2">
              <button className="flex items-center space-x-2 border border-[#EC4899] text-[#F5F5F5] px-4 py-2 font-['JetBrains_Mono'] text-xs uppercase hover:bg-[#EC4899] hover:text-black transition-colors">
                <Icons.GitPullRequest className="w-4 h-4" />
                <span>View Pull Requests</span>
              </button>
              <button className="flex items-center space-x-2 bg-[#EC4899] text-black px-4 py-2 font-['JetBrains_Mono'] font-bold text-xs uppercase hover:bg-[#F472B6] transition-colors">
                <Icons.Terminal className="w-4 h-4" />
                <span>Start Session</span>
              </button>
            </div>
          </div>

          {/* Sub-tabs for Detail View */}
          <div className="flex space-x-8 border-b border-[#EC4899] mb-8">
            <button className={`pb-3 text-sm uppercase tracking-wider transition-colors ${state === 'overview' ? 'text-[#EC4899] border-b-2 border-[#EC4899]' : 'text-[#F5F5F5] opacity-50 hover:opacity-100'}`}>
              Overview
            </button>
            <button className={`pb-3 text-sm uppercase tracking-wider transition-colors ${state === 'sessions' ? 'text-[#EC4899] border-b-2 border-[#EC4899]' : 'text-[#F5F5F5] opacity-50 hover:opacity-100'}`}>
              Session History
            </button>
          </div>

          {/* Content */}
          {state === "overview" && (
            <div className="space-y-8">
              <div className="border border-[#EC4899] bg-[#111111] p-6 clip-path-polygon">
                <h3 className="font-['JetBrains_Mono'] text-lg text-[#EC4899] uppercase mb-4">Description</h3>
                <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-80 leading-relaxed">
                  Core authentication microservice handling user registration, login, JWT token generation, and password reset flows. Built with Node.js, Express, and PostgreSQL.
                </p>
              </div>

              <div>
                <h3 className="font-['JetBrains_Mono'] text-sm uppercase text-[#EC4899] mb-4">Repository Statistics</h3>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  {renderStatBox("Total Files", "42")}
                  {renderStatBox("Lines of Code", "12,450")}
                  {renderStatBox("Languages", "3")}
                  {renderStatBox("Last Commit", "2h ago")}
                </div>
              </div>

              <div className="border border-[#EC4899] bg-[#111111] p-6 clip-path-polygon">
                <h3 className="font-['JetBrains_Mono'] text-lg text-[#EC4899] uppercase mb-4">Technology Stack</h3>
                <div className="flex flex-wrap gap-2">
                  {["Node.js", "Express", "TypeScript", "PostgreSQL", "Sequelize", "Jest", "Docker"].map(tech => (
                    <span key={tech} className="px-3 py-1 bg-[#000000] border border-[#EC4899] text-[#F5F5F5] text-xs font-['JetBrains_Mono'] uppercase">
                      {tech}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )}

          {state === "sessions" && (
            <div className="border border-[#EC4899] bg-[#111111] clip-path-polygon overflow-hidden">
              <div className="p-4 border-b border-[#111111] bg-[#000000]">
                <h3 className="font-['JetBrains_Mono'] text-sm uppercase text-[#EC4899]">Modification History</h3>
              </div>
              <div>
                {renderSessionTouchpoint("SES-8821", "Implemented 2FA TOTP logic", "Today, 10:00 AM")}
                {renderSessionTouchpoint("SES-8820", "Fixed password hash bcrypt rounds", "Yesterday, 4:30 PM")}
                {renderSessionTouchpoint("SES-8819", "Added rate limiting middleware", "Oct 24, 2023")}
                {renderSessionTouchpoint("SES-8817", "Initial repository scaffolding", "Oct 20, 2023")}
              </div>
            </div>
          )}
          </div>

          {/* Right Sidebar */}
          <div className="lg:col-span-1 space-y-6">
            <div className="border border-[#EC4899] bg-[#111111] p-4 clip-path-polygon">
              <h3 className="font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-4 flex items-center">
                <Icons.Activity className="w-4 h-4 mr-2" />
                Quick Stats
              </h3>
              <div className="space-y-3">
                <div className="flex justify-between items-center">
                  <span className="font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-70">Open PRs</span>
                  <span className="font-['JetBrains_Mono'] text-sm text-[#22C55E] font-bold">3</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-70">Issues</span>
                  <span className="font-['JetBrains_Mono'] text-sm text-[#F59E0B] font-bold">7</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-70">Contributors</span>
                  <span className="font-['JetBrains_Mono'] text-sm text-[#EC4899] font-bold">4</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-70">Stars</span>
                  <span className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] font-bold">12</span>
                </div>
              </div>
            </div>

            <div className="border border-[#EC4899] bg-[#111111] p-4 clip-path-polygon">
              <h3 className="font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-4 flex items-center">
                <Icons.Clock className="w-4 h-4 mr-2" />
                Recent Activity
              </h3>
              <div className="space-y-3">
                <div className="flex items-start space-x-2">
                  <Icons.GitCommit className="w-3 h-3 text-[#22C55E] mt-0.5 flex-shrink-0" />
                  <div>
                    <div className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-80">Pushed 2 commits</div>
                    <div className="font-['JetBrains_Mono'] text-[9px] text-[#F5F5F5] opacity-40">2h ago</div>
                  </div>
                </div>
                <div className="flex items-start space-x-2">
                  <Icons.GitPullRequest className="w-3 h-3 text-[#F59E0B] mt-0.5 flex-shrink-0" />
                  <div>
                    <div className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-80">PR #42 merged</div>
                    <div className="font-['JetBrains_Mono'] text-[9px] text-[#F5F5F5] opacity-40">5h ago</div>
                  </div>
                </div>
                <div className="flex items-start space-x-2">
                  <Icons.Tag className="w-3 h-3 text-[#EC4899] mt-0.5 flex-shrink-0" />
                  <div>
                    <div className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-80">Tag v2.4.1 created</div>
                    <div className="font-['JetBrains_Mono'] text-[9px] text-[#F5F5F5] opacity-40">1d ago</div>
                  </div>
                </div>
                <div className="flex items-start space-x-2">
                  <Icons.GitBranch className="w-3 h-3 text-[#8B5CF6] mt-0.5 flex-shrink-0" />
                  <div>
                    <div className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-80">Branch feature/auth created</div>
                    <div className="font-['JetBrains_Mono'] text-[9px] text-[#F5F5F5] opacity-40">2d ago</div>
                  </div>
                </div>
              </div>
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

export default ServiceRepositoryDetailScreen;