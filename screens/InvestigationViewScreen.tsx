import React from "react";
import * as Icons from "lucide-react";

export interface InvestigationViewScreenProps {
  state: string;
}

/**
 * States:
 * - default: Default - Header, query input, scope selector, empty results area.
 * - resultsLoaded: Results loaded - Summary of findings and list of affected files with code snippets.
 */
const InvestigationViewScreen: React.FC<InvestigationViewScreenProps> = ({ state }) => {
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
            { icon: Icons.Search, label: "Investigations", active: true },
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

  const renderCodeBlock = (code: string) => (
    <div className="bg-[#050505] border border-[#111111] p-4 font-['JetBrains_Mono'] text-xs text-[#F5F5F5] overflow-x-auto">
      <pre className="whitespace-pre-wrap">
        <code className="text-[#EC4899]">1</code> <span className="text-[#F5F5F5]">const authenticate = async (req, res) =&gt; {"{"}</span>
        {"\n"}
        <code className="text-[#EC4899]">2</code> <span className="text-[#3B82F6]">  const</span> token = req.headers.authorization;
        {"\n"}
        <code className="text-[#EC4899]">3</code> <span className="text-[#EF4444]">  if (!token) return res.status(401).send("Unauthorized");</span>
        {"\n"}
        <code className="text-[#EC4899]">4</code> <span className="text-[#3B82F6]">  try</span> {" {"}
        {"\n"}
        <code className="text-[#EC4899]">5</code> <span className="text-[#F5F5F5]">    const user = await jwt.verify(token, SECRET);</span>
        {"\n"}
        <code className="text-[#EC4899]">6</code> <span className="text-[#F5F5F5]">    return res.json(user);</span>
        {"\n"}
        <code className="text-[#EC4899]">7</code> <span className="text-[#F5F5F5]">  {"}"} catch (err) {"{"}</span>
        {"\n"}
        <code className="text-[#EC4899]">8</code> <span className="text-[#F5F5F5]">    return res.status(403).send("Forbidden");</span>
        {"\n"}
        <code className="text-[#EC4899]">9</code> <span className="text-[#F5F5F5]">  {"}"}</span>
        {"\n"}
        <code className="text-[#EC4899]">10</code> <span className="text-[#F5F5F5]">{"}"};</span>
      </pre>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] selection:bg-[#EC4899] selection:text-black">
      {renderHeader()}

      <main className="flex-1 p-6 md:p-10 overflow-y-auto custom-scrollbar">
        <div className="max-w-5xl mx-auto">
          <h1 className="font-['JetBrains_Mono'] text-3xl font-bold text-[#F5F5F5] mb-2">
            DEEP_DIVE_INVESTIGATION
          </h1>
          <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-50 mb-10">
            Perform cross-repository analysis and semantic code search.
          </p>

          <div className="border border-[#EC4899] bg-[#111111] p-6 mb-8">
            <div className="flex flex-col md:flex-row gap-4 items-end">
              <div className="flex-1 w-full">
                <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">Query Target</label>
                <input
                  type="text"
                  className="w-full h-[46px] bg-[#000000] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 focus:outline-none focus:border-[#F472B6]"
                  placeholder="e.g. Authentication middleware security flaws"
                  defaultValue={state === "resultsLoaded" ? "Authentication middleware security flaws" : ""}
                />
              </div>
              <div className="w-full md:w-48">
                <label className="block font-['JetBrains_Mono'] text-xs uppercase text-[#EC4899] mb-2">Scope</label>
                <div className="relative">
                  <select className="w-full h-[46px] bg-[#000000] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] p-3 appearance-none focus:outline-none focus:border-[#F472B6]">
                    <option>Project Wide</option>
                    <option>Single Repo</option>
                    <option>Documentation</option>
                  </select>
                  <Icons.ChevronDown className="absolute right-3 top-3.5 w-4 h-4 text-[#EC4899] pointer-events-none" />
                </div>
              </div>
              <button className="w-full md:w-auto h-[46px] bg-[#EC4899] text-black font-['JetBrains_Mono'] font-bold text-sm uppercase px-8 hover:bg-[#F472B6] transition-colors flex items-center justify-center shrink-0">
                <Icons.Search className="w-4 h-4 mr-2" />
                Scan
              </button>
            </div>
          </div>

          {state === "default" && (
            <div className="border border-dashed border-[#EC4899] bg-[#111111] bg-opacity-50 p-12 flex flex-col items-center justify-center text-center">
              <div className="w-16 h-16 border border-[#EC4899] flex items-center justify-center mb-4 rounded-full">
                <Icons.Radar className="w-8 h-8 text-[#EC4899]" />
              </div>
              <h3 className="font-['JetBrains_Mono'] text-xl text-[#F5F5F5] mb-2">Awaiting Input</h3>
              <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-50 max-w-md">
                Enter a query above to initiate a deep scan across all linked repositories and documentation nodes.
              </p>
            </div>
          )}

          {state === "resultsLoaded" && (
            <div className="space-y-6">
              <div className="flex items-center justify-between mb-4">
                <h2 className="font-['JetBrains_Mono'] text-lg text-[#EC4899] uppercase">Analysis Results</h2>
                <div className="flex items-center space-x-2 font-['JetBrains_Mono'] text-xs text-[#F5F5F5] opacity-50">
                  <span>Found 3 issues</span>
                  <span>•</span>
                  <span>Scan time: 1.2s</span>
                  <button className="flex items-center space-x-1 text-[#EC4899] hover:text-[#F472B6] transition-colors ml-4">
                    <Icons.Download className="w-3 h-3" />
                    <span>Export Report</span>
                  </button>
                </div>
              </div>

              {/* Result Item 1 */}
              <div className="border border-[#EC4899] bg-[#111111] overflow-hidden">
                <div className="bg-[#000000] p-4 border-b border-[#111111] flex justify-between items-center">
                  <div>
                    <div className="flex items-center space-x-2 mb-1">
                      <Icons.AlertTriangle className="w-4 h-4 text-[#F59E0B]" />
                      <span className="font-['JetBrains_Mono'] text-sm font-bold text-[#F5F5F5]">Missing Error Handling in Auth Controller</span>
                    </div>
                    <div className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-50">
                      File: src/controllers/auth.js • Lines: 12-45
                    </div>
                  </div>
                  <span className="px-2 py-1 bg-[#F59E0B] text-black text-[10px] uppercase font-bold font-['JetBrains_Mono']">Medium Risk</span>
                </div>
                <div className="p-4">
                  <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-70 mb-4">
                    The authentication controller lacks a try-catch block around the database query. If the database connection fails, the application will crash.
                  </p>
                  {renderCodeBlock("const authenticate = async (req, res) => {...}")}
                </div>
              </div>

               {/* Result Item 2 */}
               <div className="border border-[#EC4899] bg-[#111111] overflow-hidden">
                <div className="bg-[#000000] p-4 border-b border-[#111111] flex justify-between items-center">
                  <div>
                    <div className="flex items-center space-x-2 mb-1">
                      <Icons.Bug className="w-4 h-4 text-[#EF4444]" />
                      <span className="font-['JetBrains_Mono'] text-sm font-bold text-[#F5F5F5]">SQL Injection Vulnerability</span>
                    </div>
                    <div className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-50">
                      File: src/models/user.js • Lines: 89
                    </div>
                  </div>
                  <span className="px-2 py-1 bg-[#EF4444] text-black text-[10px] uppercase font-bold font-['JetBrains_Mono']">High Risk</span>
                </div>
                <div className="p-4">
                   <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-70 mb-4">
                    User input is directly concatenated into the SQL query string without sanitization.
                  </p>
                </div>
              </div>

              {/* Result Item 3 */}
              <div className="border border-[#EC4899] bg-[#111111] overflow-hidden">
                <div className="bg-[#000000] p-4 border-b border-[#111111] flex justify-between items-center">
                  <div>
                    <div className="flex items-center space-x-2 mb-1">
                      <Icons.AlertCircle className="w-4 h-4 text-[#F59E0B]" />
                      <span className="font-['JetBrains_Mono'] text-sm font-bold text-[#F5F5F5]">Hardcoded Secret in Environment Config</span>
                    </div>
                    <div className="font-['JetBrains_Mono'] text-[10px] text-[#F5F5F5] opacity-50">
                      File: .env.example • Lines: 3
                    </div>
                  </div>
                  <span className="px-2 py-1 bg-[#F59E0B] text-black text-[10px] uppercase font-bold font-['JetBrains_Mono']">Medium Risk</span>
                </div>
                <div className="p-4">
                   <p className="font-['JetBrains_Mono'] text-sm text-[#F5F5F5] opacity-70 mb-4">
                    The example environment file contains a real JWT secret key instead of a placeholder. This could lead to accidental exposure of production credentials.
                  </p>
                </div>
              </div>
            </div>
          )}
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

export default InvestigationViewScreen;