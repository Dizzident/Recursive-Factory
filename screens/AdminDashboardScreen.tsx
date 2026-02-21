import React from "react";
import * as Icons from "lucide-react";

export interface AdminDashboardScreenProps {
  state: string;
}

/**
 * States:
 * - userManagement: User Management Tab - User list, invite button, per-user actions.
 * - systemSettings: System Settings Tab - Form fields for AI models, storage paths, GitHub settings.
 * - inviteUserModal: Invite User Modal open - Email input, role dropdown, send invite action.
 * - editUserRoleModal: Edit User Role Modal open - User email, dropdown to change role.
 */
const AdminDashboardScreen: React.FC<AdminDashboardScreenProps> = ({ state }) => {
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
            { icon: Icons.Shield, label: "Admin", active: true },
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

  const renderUserRow = (email: string, role: string, status: "active" | "inactive") => (
    <div className="flex items-center justify-between p-4 border-b border-[#111111] hover:bg-[#0a0a0a] transition-colors group">
      <div className="flex items-center space-x-4">
        <div className="w-8 h-8 rounded-full bg-[#111111] border border-[#EC4899] flex items-center justify-center text-[#EC4899] font-['JetBrains_Mono'] text-xs">
          {email.charAt(0).toUpperCase()}
        </div>
        <div>
          <div className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5]">{email}</div>
          <div className="font-['JetBrains_Mono'] text-[10px] uppercase text-[#F5F5F5] opacity-50">{role}</div>
        </div>
      </div>
      <div className="flex items-center space-x-4">
        <div className={`flex items-center space-x-1 px-2 py-1 rounded-sm ${status === 'active' ? 'bg-[#22C55E] bg-opacity-10 text-[#22C55E]' : 'bg-[#F5F5F5] bg-opacity-10 text-[#F5F5F5]'}`}>
          <Icons.Circle className="w-2 h-2 fill-current" />
          <span className="text-[10px] uppercase font-bold">{status}</span>
        </div>
        <button className="text-[#F5F5F5] opacity-50 group-hover:opacity-100 hover:text-[#EC4899]">
          <Icons.MoreHorizontal className="w-4 h-4" />
        </button>
      </div>
    </div>
  );

  const renderInviteUserModal = () => (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-90 backdrop-blur-sm">
      <div className="bg-[#111111] border border-[#EC4899] w-full max-w-md p-1 clip-path-polygon relative shadow-[0_0_50px_rgba(236,72,153,0.2)]">
        <div className="bg-[#000000] p-6">
          <div className="flex items-center justify-between mb-6">
            <h2 className="font-['JetBrains_Mono'] text-xl text-[#EC4899] uppercase">
              Invite User
            </h2>
            <button className="text-[#F5F5F5] hover:text-[#EC4899]">
              <Icons.X className="w-6 h-6" />
            </button>
          </div>
          <div className="space-y-4">
            <div>
              <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">Email Address</label>
              <input type="email" className="w-full bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 focus:outline-none focus:border-[#F472B6]" placeholder="user@domain.com" />
            </div>
            <div>
              <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">Role Assignment</label>
              <div className="relative">
                <select className="w-full bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 appearance-none focus:outline-none focus:border-[#F472B6]">
                  <option>Standard</option>
                  <option>Power User</option>
                  <option>Admin</option>
                </select>
                <Icons.ChevronDown className="absolute right-3 top-3.5 w-4 h-4 text-[#EC4899] pointer-events-none" />
              </div>
            </div>
            <button className="w-full py-3 bg-[#EC4899] text-black font-['JetBrains_Mono'] font-bold text-sm uppercase hover:bg-[#F472B6] shadow-[0_0_15px_#EC4899] transition-all mt-4">
              Send Invitation
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  const renderEditRoleModal = () => (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-90 backdrop-blur-sm">
      <div className="bg-[#111111] border border-[#EC4899] w-full max-w-md p-1 clip-path-polygon relative shadow-[0_0_50px_rgba(236,72,153,0.2)]">
        <div className="bg-[#000000] p-6">
          <div className="flex items-center justify-between mb-6">
            <h2 className="font-['JetBrains_Mono'] text-xl text-[#EC4899] uppercase">
              Modify Access
            </h2>
            <button className="text-[#F5F5F5] hover:text-[#EC4899]">
              <Icons.X className="w-6 h-6" />
            </button>
          </div>
          <div className="space-y-4">
            <div className="p-3 bg-[#111111] border border-[#111111] text-center">
              <div className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5]">dev@factory.com</div>
            </div>
            <div>
              <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">New Role</label>
              <div className="relative">
                <select className="w-full bg-[#111111] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 appearance-none focus:outline-none focus:border-[#F472B6]">
                  <option>Standard</option>
                  <option>Power User</option>
                  <option>Admin</option>
                </select>
                <Icons.ChevronDown className="absolute right-3 top-3.5 w-4 h-4 text-[#EC4899] pointer-events-none" />
              </div>
            </div>
            <button className="w-full py-3 bg-[#EC4899] text-black font-['JetBrains_Mono'] font-bold text-sm uppercase hover:bg-[#F472B6] shadow-[0_0_15px_#EC4899] transition-all mt-4">
              Update Permissions
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}

      <main className="flex-1 p-6 md:p-10 overflow-y-auto custom-scrollbar">
        <div className="max-w-5xl mx-auto">
          <h1 className="font-['JetBrains_Mono'] text-3xl font-bold text-[#F5F5F5] mb-2">
            ADMINISTRATIVE_CONSOLE
          </h1>
          <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-50 mb-10">
            Manage user access, system configuration, and global parameters.
          </p>

          {/* Tabs */}
          <div className="flex space-x-8 border-b border-[#EC4899] mb-8">
            <button className={`pb-3 text-sm uppercase tracking-wider transition-colors ${state === 'userManagement' || state === 'inviteUserModal' || state === 'editUserRoleModal' ? 'text-[#EC4899] border-b-2 border-[#EC4899]' : 'text-[#F5F5F5] opacity-70 hover:opacity-100'}`}>
              User Management
            </button>
            <button className={`pb-3 text-sm uppercase tracking-wider transition-colors ${state === 'systemSettings' ? 'text-[#EC4899] border-b-2 border-[#EC4899]' : 'text-[#F5F5F5] opacity-70 hover:opacity-100'}`}>
              System Settings
            </button>
          </div>

          {/* Tab Content */}
          {(state === "userManagement" || state === "inviteUserModal" || state === "editUserRoleModal") && (
            <div>
              <div className="flex justify-between items-center mb-6">
                <h2 className="font-['JetBrains_Mono'] text-lg text-[#F5F5F5] uppercase">Active Users (4)</h2>
                <button className="flex items-center space-x-2 bg-[#EC4899] text-black px-4 py-2 font-['JetBrains_Mono'] text-xs uppercase font-bold hover:bg-[#F472B6] transition-colors">
                  <Icons.Plus className="w-3 h-3" />
                  <span>Invite User</span>
                </button>
              </div>
              <div className="border border-[#EC4899] bg-[#111111] clip-path-polygon overflow-hidden">
                {renderUserRow("admin@factory.com", "Admin", "active")}
                {renderUserRow("lead_dev@factory.com", "Power User", "active")}
                {renderUserRow("dev@factory.com", "Standard", "active")}
                {renderUserRow("guest@factory.com", "Standard", "inactive")}
              </div>
            </div>
          )}

          {state === "systemSettings" && (
            <div className="space-y-6">
              <div className="border border-[#EC4899] bg-[#111111] p-6 clip-path-polygon">
                <h3 className="font-['JetBrains_Mono'] text-sm uppercase text-[#EC4899] mb-6 border-b border-[#111111] pb-2">AI Configuration</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div>
                    <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#F5F5F5] mb-2">Default Model</label>
                    <select className="w-full bg-[#000000] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 focus:outline-none focus:border-[#F472B6]">
                      <option>Claude 3.5 Sonnet</option>
                      <option>GPT-4 Turbo</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#F5F5F5] mb-2">API Key</label>
                    <div className="relative">
                      <input type="password" value="sk-****************" className="w-full bg-[#000000] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 pr-10 focus:outline-none focus:border-[#F472B6]" readOnly />
                      <button className="absolute right-3 top-3 text-[#EC4899] hover:text-[#F472B6]">
                        <Icons.Eye className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              <div className="border border-[#EC4899] bg-[#111111] p-6 clip-path-polygon">
                <h3 className="font-['JetBrains_Mono'] text-sm uppercase text-[#EC4899] mb-6 border-b border-[#111111] pb-2">Storage & Filesystem</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div>
                    <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#F5F5F5] mb-2">Project Root Path</label>
                    <input type="text" value="/var/lib/factory/projects" className="w-full bg-[#000000] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 focus:outline-none focus:border-[#F472B6]" />
                  </div>
                  <div>
                    <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#F5F5F5] mb-2">Log Retention (Days)</label>
                    <input type="number" value="30" className="w-full bg-[#000000] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 focus:outline-none focus:border-[#F472B6]" />
                  </div>
                </div>
              </div>

              <div className="flex justify-end">
                <button className="px-8 py-3 bg-[#EC4899] text-black font-['JetBrains_Mono'] font-bold text-sm uppercase hover:bg-[#F472B6] shadow-[0_0_15px_#EC4899] transition-all">
                  Save Configuration
                </button>
              </div>
            </div>
          )}
        </div>
      </main>

      {state === "inviteUserModal" && renderInviteUserModal()}
      {state === "editUserRoleModal" && renderEditRoleModal()}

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

export default AdminDashboardScreen;