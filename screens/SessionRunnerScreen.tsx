import React from "react";
import * as Icons from "lucide-react";

export interface SessionRunnerScreenProps {
  state: string;
}

/**
 * States:
 * - default: Refinement Mode - Chat view with back-and-forth dialogue, text input area visible.
 * - planApproval: Plan Approval - Approval Panel visible in chat view, summarizing actions with Approve/Reject buttons.
 * - executing: Executing Mode - Terminal-style logs scrolling in real-time. Input area hidden. No approval banner.
 * - completed: Session Completed - "Session Completed" banner at top. Link to "View Generated Documentation".
 * - failed: Session Failed - "Session Failed" banner at top with summary of error.
 */
const SessionRunnerScreen: React.FC<SessionRunnerScreenProps> = ({ state }) => {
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
                item.active ? "text-[#4A6FA5]" : "text-[#F5F5F5] hover:text-[#4A6FA5]"
              }`}
            >
              {item.label}
              {item.active && (
                <div className="absolute bottom-[-13px] left-0 w-full h-[2px] bg-[#4A6FA5] shadow-[0_0_10px_#4A6FA5]" />
              )}
            </button>
          ))}
        </div>
        {/* Conditional Link for Completed State in Header */}
        {state === "completed" && (
          <button className="flex items-center space-x-2 text-[#22C55E] hover:text-[#4ADE80] font-['JetBrains_Mono'] text-sm uppercase tracking-wider transition-colors">
            <Icons.FileText className="w-4 h-4" />
            <span>View Generated Documentation</span>
          </button>
        )}
      </div>
    </nav>
  );

  const renderMainNav = () => (
    <header className="h-16 border-b border-[#EC4899] bg-[#000000] flex items-center justify-between px-6 relative z-20">
      <div className="flex items-center space-x-8">
        <div className="font-['JetBrains_Mono'] font-bold text-xl text-[#4A6FA5] tracking-tight">
          <span className="text-[#F5F5F5]">&gt;&gt;</span> RECURSIVE_FACTORY
        </div>
        <div className="flex items-center space-x-6 font-['JetBrains_Mono'] text-sm text-[#F5F5F5]">
          {[
            { icon: Icons.LayoutDashboard, label: "Dashboard" },
            { icon: Icons.FolderKanban, label: "Projects" },
            { icon: Icons.Search, label: "Investigations" },
          ].map((item) => (
            <button
              key={item.label}
              className="flex items-center space-x-2 hover:text-[#4A6FA5] transition-colors"
            >
              <item.icon className="w-4 h-4" />
              <span className="uppercase">{item.label}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="flex items-center space-x-4">
        <div className="flex items-center space-x-2 px-3 py-1 border border-[#4A6FA5] text-[#4A6FA5] text-xs font-['JetBrains_Mono'] uppercase bg-[#111111]">
          <Icons.Activity className="w-3 h-3 animate-pulse" />
          <span>System Online</span>
        </div>
        <div className="w-8 h-8 rounded-full border border-[#4A6FA5] flex items-center justify-center bg-[#111111] overflow-hidden">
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

  const renderSidebar = () => (
    <aside className="w-64 border-r border-[#EC4899] bg-[#111111] hidden lg:flex flex-col h-[calc(100vh-64px)]">
      <div className="p-4 border-b border-[#111111]">
        <h2 className="font-['JetBrains_Mono'] text-[#4A6FA5] text-xs uppercase tracking-widest mb-4">
          Active Session
        </h2>
        <div className="bg-[#000000] border border-[#4A6FA5] p-3 clip-path-polygon cursor-pointer hover:bg-[#222] hover:border-[#5C82B8] transition-colors group">
          <div className="flex justify-between items-start mb-2">
            <span className="text-[#F5F5F5] font-bold text-sm font-['JetBrains_Mono']">
              AUTH_SERVICE_V2
            </span>
            <Icons.Zap className="w-3 h-3 text-[#22C55E]" />
          </div>
          <div className="text-[#F5F5F5] opacity-70 text-xs font-['JetBrains_Mono']">
            ID: #8821-AFX
          </div>
          <div className="mt-2 opacity-0 group-hover:opacity-100 text-[#4A6FA5] text-[10px] uppercase tracking-wider transition-opacity">
            View Session Details
          </div>
        </div>
      </div>

      <div className="p-4 flex-1">
        <h2 className="font-['JetBrains_Mono'] text-[#F5F5F5] text-xs uppercase tracking-widest mb-4 opacity-50">
          Agent Config
        </h2>
        <div className="space-y-4">
          <div>
            <div className="text-[#4A6FA5] text-xs font-['JetBrains_Mono'] mb-1">AGENT</div>
            <div className="text-[#F5F5F5] text-sm font-['JetBrains_Mono']">Feature Dev Alpha</div>
          </div>
          <div>
            <div className="text-[#4A6FA5] text-xs font-['JetBrains_Mono'] mb-1">MODEL</div>
            <div className="text-[#F5F5F5] text-sm font-['JetBrains_Mono']">Claude 3.5 Sonnet</div>
          </div>
          <div>
            <div className="text-[#4A6FA5] text-xs font-['JetBrains_Mono'] mb-1">CONTEXT</div>
            <div className="text-[#F5F5F5] text-sm font-['JetBrains_Mono']">200k Tokens</div>
          </div>
        </div>
      </div>

      <div className="p-4 border-t border-[#4A6FA5]">
        <div className="flex items-center justify-between text-xs font-['JetBrains_Mono']">
          <span className="text-[#F5F5F5] opacity-50">MEMORY USAGE</span>
          <span className="text-[#22C55E]">14%</span>
        </div>
        <div className="w-full h-1 bg-[#000000] mt-2">
          <div className="h-full w-[14%] bg-[#22C55E]" />
        </div>
      </div>
    </aside>
  );

  const renderChatMessage = (
    sender: "agent" | "user" | "system",
    content: React.ReactNode,
    timestamp: string
  ) => {
    const isAgent = sender === "agent";
    const isSystem = sender === "system";
    const align = isAgent || isSystem ? "items-start" : "items-end";
    const bubbleColor = isSystem
      ? "bg-[#111111] border-[#4A6FA5] border-double border-2"
      : isAgent
      ? "bg-[#000000] border border-[#4A6FA5]"
      : "bg-[#4A6FA5] text-black";
    const textColor = isSystem ? "text-[#4A6FA5]" : isAgent ? "text-[#F5F5F5]" : "text-black";
    const iconColor = isSystem ? "text-[#EC4899]" : isAgent ? "text-[#22C55E]" : "text-[#BE185D]";
    const Icon = isSystem ? Icons.Cpu : isAgent ? Icons.Bot : Icons.User;

    return (
      <div className={`flex ${align} mb-6`}>
        {!isSystem && (
          <div className="flex-shrink-0 mr-3 mt-1">
            <div
              className={`w-8 h-8 rounded-sm border flex items-center justify-center ${isAgent ? "bg-[#000000] border-[#22C55E]" : "bg-[#EC4899] border-transparent"}`}
            >
              <Icon className={`w-4 h-4 ${isAgent ? "text-[#22C55E]" : "text-black"}`} />
            </div>
          </div>
        )}
        <div className={`flex flex-col max-w-[85%] ${isSystem ? "w-full" : ""}`}>
          <div className={`font-['JetBrains_Mono'] text-xs mb-1 opacity-50 ${isSystem ? "text-center" : ""}`}>
            {timestamp}
          </div>
          <div
            className={`p-4 ${bubbleColor} ${textColor} font-['JetBrains_Mono'] text-sm leading-relaxed clip-path-polygon`}
          >
            {content}
          </div>
        </div>
      </div>
    );
  };

  const renderTerminalLog = (lineNumber: number, content: string, type: "cmd" | "out" | "err") => {
    let colorClass = "text-[#F5F5F5]";
    if (type === "cmd") colorClass = "text-[#F5F5F5]";
    if (type === "out") colorClass = "text-[#22C55E]";
    if (type === "err") colorClass = "text-[#EF4444]";

    return (
      <div className="flex font-['JetBrains_Mono'] text-sm">
        <div className="w-12 text-right pr-3 text-[#4A6FA5] opacity-50 select-none border-r border-[#111111]">
          {lineNumber.toString().padStart(3, "0")}
        </div>
        <div className={`pl-2 ${colorClass}`}>{content}</div>
      </div>
    );
  };

  const renderApprovalPanel = () => (
    <div className="w-full border-2 border-double border-[#4A6FA5] bg-[#111111] p-1 mb-6 clip-path-polygon relative overflow-hidden">
      <div className="absolute top-0 left-0 w-full h-1 bg-[#4A6FA5]" />
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center p-6 gap-4">
        <div className="flex-1">
          <h3 className="font-['JetBrains_Mono'] text-[#4A6FA5] text-lg font-bold mb-2 flex items-center">
            <Icons.CheckCircle className="w-5 h-5 mr-2" />
            EXECUTION PLAN READY
          </h3>
          <ul className="space-y-2 font-['JetBrains_Mono'] text-sm text-[#F5F5F5]">
            <li className="flex items-center">
              <span className="text-[#22C55E] mr-2">►</span>
              Initialize Repository Structure (React/Node)
            </li>
            <li className="flex items-center">
              <span className="text-[#22C55E] mr-2">►</span>
              Implement JWT Authentication Flow
            </li>
            <li className="flex items-center">
              <span className="text-[#22C55E] mr-2">►</span>
              Configure Database Schemas (PostgreSQL)
            </li>
            <li className="flex items-center">
              <span className="text-[#22C55E] mr-2">►</span>
              Generate API Documentation
            </li>
          </ul>
        </div>
        <div className="flex space-x-4">
          <button className="px-6 py-3 border border-[#666] text-[#F5F5F5] font-['JetBrains_Mono'] text-sm uppercase tracking-wider hover:border-[#F5F5F5] transition-colors">
            Reject
          </button>
          <button className="px-6 py-3 bg-[#4A6FA5] text-black font-['JetBrains_Mono'] font-bold text-sm uppercase tracking-wider hover:bg-[#5C82B8] hover:shadow-[0_0_15px_#4A6FA5] transition-all flex items-center">
            <Icons.Play className="w-4 h-4 mr-2" />
            Approve Plan
          </button>
        </div>
      </div>
    </div>
  );

  const renderStatusBanner = (type: "completed" | "failed") => {
    const isSuccess = type === "completed";
    const bgColor = isSuccess ? "bg-[#22C55E]" : "bg-[#EF4444]";
    const Icon = isSuccess ? Icons.CheckCircle : Icons.AlertOctagon;
    const title = isSuccess ? "SESSION COMPLETED" : "SESSION FAILED";
    const message = isSuccess
      ? "All tasks executed successfully."
      : "Runtime Error: Timeout connecting to external API endpoint.";

    return (
      <div className={`mb-6 border-l-4 ${bgColor} bg-[#111111] p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4`}>
        <div className="flex items-center">
          <Icon className={`w-6 h-6 ${bgColor} mr-4`} />
          <div>
            <h3 className="font-['JetBrains_Mono'] font-bold text-lg text-[#F5F5F5]">{title}</h3>
            <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-70">{message}</p>
          </div>
        </div>
        {isSuccess && (
          <button className="px-4 py-2 bg-[#22C55E] text-black font-['JetBrains_Mono'] text-xs uppercase hover:bg-[#4ADE80] transition-colors flex items-center">
            <Icons.FileText className="w-4 h-4 mr-2" />
            View Documentation
          </button>
        )}
      </div>
    );
  };

  const renderInputArea = () => (
    <div className="p-6 border-t border-[#4A6FA5] bg-[#111111]">
      <div className="relative">
          <textarea
          className="w-full bg-[#000000] border border-[#4A6FA5] text-[#F5F5F5] font-['JetBrains_Mono'] text-sm p-4 pr-12 h-32 focus:outline-none focus:border-[#5C82B8] focus:shadow-[0_0_10px_#4A6FA5] resize-none"
          placeholder="Enter command or response..."
        />
        <button className="absolute bottom-4 right-4 bg-[#4A6FA5] text-black p-2 hover:bg-[#5C82B8] transition-colors">
          <Icons.Send className="w-5 h-5" />
        </button>
      </div>
      <div className="flex justify-between mt-2 font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-50">
        <span>[CTRL+ENTER] to send</span>
        <span>Tokens: 0 / 4000</span>
      </div>
    </div>
  );

  const renderRefinementContent = () => (
    <div className="flex-1 overflow-y-auto p-6 custom-scrollbar space-y-6">
      {renderChatMessage(
        "agent",
        <>
          <p className="mb-2">I have analyzed the requirements for the authentication service.</p>
          <p className="mb-2">
            Before I proceed, I need to clarify the database schema. Are we using a relational
            database (PostgreSQL) or a NoSQL solution (MongoDB)?
          </p>
          <p>Also, should I include 2FA (Two-Factor Authentication) in the initial scope?</p>
        </>,
        "10:42:15"
      )}
      {renderChatMessage(
        "user",
        "We'll use PostgreSQL. No 2FA for now, just standard JWT.",
        "10:43:02"
      )}
      {renderChatMessage(
        "agent",
        <>
          <p className="mb-2">Understood. Here is the proposed plan:</p>
          <p className="mb-4">
            1. Initialize Node.js/Express repository.<br />
            2. Setup Sequelize ORM for PostgreSQL.<br />
            3. Implement /login and /register endpoints.<br />
            4. Generate JWT tokens with RS256 algorithm.<br />
            5. Create middleware for protected routes.
          </p>
          <p>Please review and approve the execution plan below.</p>
        </>,
        "10:43:15"
      )}
      {/* Only render approval panel if state is planApproval */}
      {state === "planApproval" && renderApprovalPanel()}
    </div>
  );

  const renderExecutingContent = () => (
    <div className="flex-1 overflow-y-auto p-0 bg-[#050505] custom-scrollbar font-['JetBrains_Mono'] relative">
      {/* Auto-scroll indicator */}
      <div className="absolute top-4 right-4 z-10 flex items-center space-x-2 px-3 py-1 bg-[#000] border border-[#22C55E] text-[#22C55E] text-xs uppercase rounded-sm">
        <Icons.ArrowDown className="w-3 h-3 animate-bounce" />
        <span>Following Tail</span>
      </div>
      <div className="p-4 space-y-1">
        {renderTerminalLog(1, "$ npm install express sequelize pg jsonwebtoken bcryptjs", "cmd")}
        {renderTerminalLog(2, "added 127 packages in 3s", "out")}
        {renderTerminalLog(3, "", "out")}
        {renderTerminalLog(4, "$ git init", "cmd")}
        {renderTerminalLog(5, "Initialized empty Git repository in /workspace/auth-service", "out")}
        {renderTerminalLog(6, "", "out")}
        {renderTerminalLog(7, "$ touch src/models/User.js", "cmd")}
        {renderTerminalLog(8, "Creating model structure...", "out")}
        {renderTerminalLog(9, "Defining User schema: { id, email, passwordHash, createdAt }", "out")}
        {renderTerminalLog(10, "Validating constraints...", "out")}
        {renderTerminalLog(11, "Generating migration file... 20231027001-create-user.js", "out")}
        {renderTerminalLog(12, "", "out")}
        {renderTerminalLog(13, "$ git add .", "cmd")}
        {renderTerminalLog(14, "$ git commit -m 'feat: initial user model and db setup'", "cmd")}
        {renderTerminalLog(15, "[master 8a2b3c] feat: initial user model and db setup", "out")}
        {renderTerminalLog(16, " 4 files changed, 120 insertions(+)", "out")}
        {renderTerminalLog(17, "", "out")}
        {renderTerminalLog(18, ">> GENERATING CONTROLLERS...", "out")}
        {renderTerminalLog(19, ">> CREATING ROUTES /api/v1/auth/*", "out")}
        {renderTerminalLog(20, ">> WRITING UNIT TESTS...", "out")}
        {renderTerminalLog(21, ">> COMPILING...", "out")}
        {renderTerminalLog(22, "> BUILD SUCCESSFUL", "out")}
        {renderTerminalLog(23, "Running automated security scan...", "out")}
        {renderTerminalLog(24, "No vulnerabilities found.", "out")}
        {renderTerminalLog(25, "", "out")}
        <div className="flex items-center text-[#4A6FA5] animate-pulse mt-4">
          <span className="mr-2">█</span>
          <span>PROCESSING NEXT COMMAND...</span>
        </div>
      </div>
    </div>
  );

  const renderCompletedContent = () => (
    <div className="flex-1 overflow-y-auto p-6 custom-scrollbar">
      {renderStatusBanner("completed")}
      <div className="space-y-6">
        {renderChatMessage(
          "system",
          "SESSION SUMMARY: All tasks completed successfully. Repository pushed to GitHub.",
          "11:05:00"
        )}
        <div className="border border-[#EC4899] bg-[#111111] p-6 clip-path-polygon">
          <h4 className="font-['JetBrains_Mono'] text-[#4A6FA5] text-sm uppercase mb-4">
            Generated Artifacts
          </h4>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="flex items-center space-x-3 p-3 border border-[#111111] bg-[#000000] hover:border-[#EC4899] transition-colors cursor-pointer">
              <Icons.Github className="w-6 h-6 text-[#F5F5F5]" />
              <div>
                <div className="font-['JetBrains_Mono'] text-[#F5F5F5] text-sm">auth-service-repo</div>
                <div className="font-['JetBrains_Mono'] text-[#4A6FA5] text-xs">github.com/factory/auth</div>
              </div>
            </div>
            <div className="flex items-center space-x-3 p-3 border border-[#111111] bg-[#000000] hover:border-[#EC4899] transition-colors cursor-pointer">
              <Icons.FileText className="w-6 h-6 text-[#F5F5F5]" />
              <div>
                <div className="font-['JetBrains_Mono'] text-[#F5F5F5] text-sm">API_Documentation.md</div>
                <div className="font-['JetBrains_Mono'] text-[#EC4899] text-xs">Updated 2m ago</div>
              </div>
            </div>
          </div>
        </div>
        {renderChatMessage(
          "agent",
          "The authentication service is now live. Documentation has been updated in the project wiki. Would you like me to start a new session to integrate this with the frontend?",
          "11:05:15"
        )}
      </div>
    </div>
  );

  const renderFailedContent = () => (
    <div className="flex-1 overflow-y-auto p-6 custom-scrollbar">
      {renderStatusBanner("failed")}
      <div className="space-y-6">
        {renderChatMessage(
          "system",
          "SESSION TERMINATED: Critical error encountered during step 3.",
          "09:15:42"
        )}
        <div className="border border-[#EF4444] bg-[#000000] p-4 font-['JetBrains_Mono'] text-sm text-[#F5F5F5] overflow-x-auto">
          <div className="text-[#EF4444] mb-2">ERROR TRACE:</div>
          <pre className="text-xs opacity-80">
{`Error: Connection refused at Database.connect (/src/db.js:45:12)
    at processTicksAndRejections (node:internal/process/task_queues:96:5)
    at async runMigration (/src/migrate.js:12:9)
    at async Session.execute (/src/core/session.js:88:21)`}
          </pre>
        </div>
        {renderChatMessage(
          "agent",
          "The database connection failed. I've rolled back the migration changes. Please check your database credentials or network configuration before retrying.",
          "09:16:00"
        )}
      </div>
    </div>
  );

  return (
    <div className="h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] overflow-hidden selection:bg-[#EC4899] selection:text-black">
      {renderMainNav()}
      {renderProjectSubNav()}

      <div className="flex flex-1 overflow-hidden">
        {renderSidebar()}

        <main className="flex-1 flex flex-col relative bg-[#000000]">
          {/* Main Content Area */}
          <div className="flex-1 overflow-hidden relative">
            {/* Scanline effect */}
            <div className="absolute inset-0 pointer-events-none bg-[linear-gradient(rgba(18,16,16,0)_50%,rgba(0,0,0,0.25)_50%),linear-gradient(90deg,rgba(255,0,0,0.06),rgba(0,255,0,0.02),rgba(0,0,255,0.06))] z-10 bg-[length:100%_2px,3px_100%]" />
            
            {state === "default" && renderRefinementContent()}
            {state === "planApproval" && renderRefinementContent()}
            {state === "executing" && renderExecutingContent()}
            {state === "completed" && renderCompletedContent()}
            {state === "failed" && renderFailedContent()}
          </div>

          {/* Input Area - Only visible in Refinement/PlanApproval modes */}
          {(state === "default" || state === "planApproval") && renderInputArea()}
        </main>
      </div>

      <footer className="h-8 border-t border-[#4A6FA5] bg-[#111111] flex items-center justify-between px-4 font-['JetBrains_Mono'] text-xs">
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
          height: 6px;
        }
        .custom-scrollbar::-webkit-scrollbar-track {
          background: #000000;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb {
          background: #4A6FA5;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover {
          background: #5C82B8;
        }
      `}</style>
    </div>
  );
};

export default SessionRunnerScreen;