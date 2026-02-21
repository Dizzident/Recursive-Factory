import React from "react";
import * as Icons from "lucide-react";

export interface DocumentationWikiScreenProps {
  state: string;
}

/**
 * States:
 * - default: Default - Split view with file tree sidebar on left and rendered Markdown content on right.
 */
const DocumentationWikiScreen: React.FC<DocumentationWikiScreenProps> = ({ state }) => {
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
            { id: "repos", label: "REPOSITORIES" },
            { id: "docs", label: "DOCUMENTATION", active: true },
          ].map((item) => (
            <button
              key={item.id}
              className={`font-['JetBrains_Mono'] text-sm uppercase tracking-wider relative transition-colors duration-200 px-3 py-1 rounded-t ${
                item.active ? "text-[#EC4899] bg-[#EC4899]/10" : "text-[#F5F5F5] hover:text-[#EC4899] hover:bg-[#1a1a1a]"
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
          <Icons.Lock className="w-3 h-3 text-[#EC4899]" />
          <span className="font-['JetBrains_Mono'] text-[10px] uppercase text-[#F5F5F5] opacity-50">Read Only</span>
        </div>
      </div>
    </nav>
  );

  const renderFileTreeItem = (name: string, type: "file" | "folder", active: boolean) => (
    <div
      className={`flex items-center space-x-2 py-2 px-3 cursor-pointer transition-colors text-sm font-['JetBrains_Mono'] ${
        active
          ? "bg-[#EC4899] text-black font-bold"
          : "text-[#F5F5F5] hover:bg-[#1a1a1a] hover:text-[#EC4899]"
      }`}
    >
      {type === "folder" ? (
        <>
          <Icons.ChevronDown className="w-3 h-3 opacity-70" />
          <Icons.Folder className="w-4 h-4 text-[#EC4899]" />
        </>
      ) : (
        <>
          <span className="w-3 h-3" />
          <Icons.FileText className="w-4 h-4" />
        </>
      )}
      <span>{name}</span>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}
      {renderProjectSubNav()}

      <div className="flex flex-1 overflow-hidden">
        {/* Sidebar */}
        <aside className="w-64 border-r border-[#EC4899] bg-[#111111] hidden lg:flex flex-col">
          <div className="p-4 border-b border-[#111111]">
            <h2 className="font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] tracking-widest">
              Wiki Structure
            </h2>
          </div>
          <div className="flex-1 overflow-y-auto custom-scrollbar p-2">
            {renderFileTreeItem("root", "folder", false)}
            <div className="ml-2 border-l border-[#EC4899]/30 pl-2 space-y-1">
              {renderFileTreeItem("Project_Overview.md", "file", false)}
              {renderFileTreeItem("Architecture", "folder", false)}
              <div className="ml-2 border-l border-[#EC4899]/30 pl-2 space-y-1">
                {renderFileTreeItem("System_Design.md", "file", false)}
                {renderFileTreeItem("Database_Schema.md", "file", true)}
              </div>
              {renderFileTreeItem("API_Reference", "folder", false)}
              <div className="ml-2 border-l border-[#EC4899]/30 pl-2 space-y-1">
                {renderFileTreeItem("Auth_Endpoints.md", "file", false)}
                {renderFileTreeItem("User_Service.md", "file", false)}
              </div>
            </div>
          </div>
        </aside>

        {/* Content Area */}
        <main className="flex-1 overflow-y-auto custom-scrollbar bg-[#000000]">
          <div className="max-w-4xl mx-auto p-8 md:p-12">
            <div className="flex items-center justify-between mb-8 border-b border-[#111111] pb-4">
              <div>
                <h1 className="text-3xl font-bold text-[#F5F5F5] mb-2">Database Schema</h1>
                <div className="flex items-center space-x-4 text-xs text-[#F5F5F5] opacity-50 font-['JetBrains_Mono']">
                  <span>Last Updated: 2 hours ago</span>
                  <span>•</span>
                  <span>Generated by: Session #8821</span>
                </div>
              </div>
              <button className="flex items-center space-x-2 text-[#EC4899] hover:text-[#F472B6] text-sm uppercase">
                <Icons.Download className="w-4 h-4" />
                <span>Export MD</span>
              </button>
            </div>

            <div className="prose prose-invert max-w-none font-['JetBrains_Mono'] text-[#F5F5F5]">
              <p className="mb-4">
                This document outlines the relational database structure utilized by the authentication service. All tables are managed via Sequelize ORM migrations.
              </p>
              
              <h2 className="text-xl font-bold text-[#EC4899] mb-4 mt-8">Users Table</h2>
              <div className="border border-[#333333] bg-[#0a0a0a] overflow-x-auto mb-6 rounded">
                <table className="w-full text-sm text-left">
                  <thead className="text-xs uppercase bg-[#1a1a1a] text-[#EC4899]">
                    <tr>
                      <th className="px-4 py-3 font-semibold">Column</th>
                      <th className="px-4 py-3 font-semibold">Type</th>
                      <th className="px-4 py-3 font-semibold">Attributes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#333333]">
                    <tr>
                      <td className="px-4 py-3 font-bold text-[#F5F5F5]">id</td>
                      <td className="px-4 py-3 text-[#F5F5F5]">UUID</td>
                      <td className="px-4 py-3 text-[#F5F5F5]">PK, Auto-gen</td>
                    </tr>
                    <tr>
                      <td className="px-4 py-3 font-bold text-[#F5F5F5]">email</td>
                      <td className="px-4 py-3 text-[#F5F5F5]">VARCHAR(255)</td>
                      <td className="px-4 py-3 text-[#F5F5F5]">Unique, Not Null</td>
                    </tr>
                    <tr>
                      <td className="px-4 py-3 font-bold text-[#F5F5F5]">password_hash</td>
                      <td className="px-4 py-3 text-[#F5F5F5]">TEXT</td>
                      <td className="px-4 py-3 text-[#F5F5F5]">Bcrypt</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <h2 className="text-xl font-bold text-[#EC4899] mb-4 mt-8">Relationships</h2>
              <ul className="list-disc pl-5 space-y-2 opacity-80">
                <li>Users <span className="text-[#EC4899]">1:N</span> Sessions</li>
                <li>Users <span className="text-[#EC4899]">1:N</span> Tokens</li>
              </ul>
            </div>
          </div>
        </main>
      </div>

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

export default DocumentationWikiScreen;