import React from "react";
import * as Icons from "lucide-react";

export interface LoginScreenProps {
  state: string;
}

/**
 * States:
 * - default: Default state - Displays logo, title, description, and primary "Login with GitHub" button.
 */
const LoginScreen: React.FC<LoginScreenProps> = ({ state }) => {
  const renderLogo = () => (
    <div className="font-['Courier_New',monospace] text-[#EC4899] leading-none text-center select-none mb-8">
      <pre className="text-[10px] md:text-xs text-[#F5F5F5] opacity-50 mb-2 whitespace-pre font-mono">
{`   ____  __  __          _____   _____ _    ___     __
  / __ \\|  \\/  |   /\\   |  __ \\ / ____| |  | \\ \\   / /
 | |  | | \\  / |  /  \\  | |__) | |    | |__| |\\ \\_/ / 
 | |  | | |\\/| | / /\\ \\ |  _  /| |    |  __  | \\   /  
 | |__| | |  | |/ ____ \\| | \\ \\| |____| |  | |  | |   
  \\____/|_|  |_/_/    \\_\\_|  \\_\\\\_____|_|  |_|  |_|   
                                                      `}
      </pre>
      <div className="text-xl md:text-2xl font-bold tracking-widest border-t-2 border-[#EC4899] pt-4 mt-4 block">
        RECURSIVE_FACTORY
      </div>
    </div>
  );

  const renderLoginButton = () => (
    <button className="group relative w-full bg-[#000000] border border-[#EC4899] text-[#F5F5F5] font-['JetBrains_Mono'] font-bold text-sm uppercase tracking-widest py-4 px-6 transition-all duration-300 hover:bg-[#EC4899] hover:text-black hover:shadow-[0_0_20px_#EC4899] flex items-center justify-center rounded-sm">
      <Icons.Github className="w-5 h-5 mr-3 group-hover:animate-bounce" />
      <span>Initialize Session via GitHub</span>
    </button>
  );

  const renderDecorations = () => (
    <div className="absolute inset-0 pointer-events-none overflow-hidden">
      {/* Corner accents */}
      <div className="absolute top-0 left-0 w-16 h-16 border-t-2 border-l-2 border-[#EC4899]" />
      <div className="absolute top-0 right-0 w-16 h-16 border-t-2 border-r-2 border-[#EC4899]" />
      <div className="absolute bottom-0 left-0 w-16 h-16 border-b-2 border-l-2 border-[#EC4899]" />
      <div className="absolute bottom-0 right-0 w-16 h-16 border-b-2 border-r-2 border-[#EC4899]" />
      
      {/* Grid overlay */}
      <div className="absolute inset-0 bg-[linear-gradient(rgba(236,72,153,0.08)_1px,transparent_1px),linear-gradient(90deg,rgba(236,72,153,0.08)_1px,transparent_1px)] bg-[size:40px_40px]" />
    </div>
  );

  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-[#000000] text-[#F5F5F5] font-['JetBrains_Mono'] relative overflow-hidden selection:bg-[#EC4899] selection:text-black">
      {renderDecorations()}

      <div className="relative z-10 w-full max-w-md p-8 border border-[#EC4899] bg-[#111111] shadow-[0_0_30px_rgba(236,72,153,0.1)] mx-4">
        <div className="flex flex-col items-center">
          {renderLogo()}
          
          <p className="text-center text-[#F5F5F5] opacity-70 mb-10 text-sm leading-relaxed">
            Autonomous Software Development Environment.<br/>
            <span className="text-[#EC4899]">&gt; Please authenticate to access the terminal.</span>
          </p>

          {state === "default" && renderLoginButton()}
        </div>

        <div className="mt-12 text-center">
          <div className="text-[10px] text-[#F5F5F5] opacity-30 uppercase tracking-widest">
            System Status: Operational
          </div>
          <div className="flex items-center justify-center mt-2 space-x-1">
            <Icons.Cpu className="w-3 h-3 text-[#22C55E]" />
            <span className="text-[10px] text-[#22C55E]">V.2.4.1-RC</span>
          </div>
        </div>
      </div>

    </div>
  );
};

export default LoginScreen;