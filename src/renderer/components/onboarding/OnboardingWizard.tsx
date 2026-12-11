import React, { useState } from "react";
import { ArrowRight } from "lucide-react";
import type { ModelItem, ThemeMode } from "@shared/ipc";
import { AuroraBackdrop } from "./AuroraBackdrop";
import { ModelSetupStep } from "./ModelSetupStep";
import { MigrationStep } from "./MigrationStep";
import { EulerIdentityFormula, EulerLogo } from "../EulerLogo";

export interface OnboardingWizardProps {
  theme: ThemeMode;
  piVersion: string;
  initialStep?: 1 | 2 | 3;
  models: ModelItem[];
  activeModel: { provider: string; id: string } | null;
  defaultContextWindow: number;
  onRefreshBootstrap: () => Promise<void>;
  onSelectDefaultModel: (provider: string, id: string) => Promise<void>;
  onFinish: () => Promise<void>;
  windowControls?: React.ReactNode;
}

const STEP_LABELS = [
  { step: 1 as const, label: "欢迎" },
  { step: 2 as const, label: "登录模型" },
  { step: 3 as const, label: "导入数据" },
];

export function OnboardingWizard({
  theme,
  piVersion,
  initialStep = 1,
  models,
  activeModel,
  defaultContextWindow,
  onRefreshBootstrap,
  onSelectDefaultModel,
  onFinish,
  windowControls,
}: OnboardingWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3>(initialStep);

  return (
    <div
      data-testid="onboarding-wizard"
      className="relative flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]"
    >
      {/* Dynamic Silk-Ribbon Aurora Glow Background */}
      <AuroraBackdrop theme={theme} intensity={step === 1 ? "hero" : "ambient"} />

      {/* Custom Frameless Drag Bar */}
      <header className="pi-drag-region relative z-20 flex h-[46px] shrink-0 items-center justify-between pl-5 pr-0">
        <div className="flex items-center gap-2.5">
          <EulerLogo size={24} />
          <span className="text-[13.5px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
            Euler
          </span>
        </div>

        {/* Minimal 3-step indicator */}
        <div className="pi-no-drag flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)]/80 bg-[var(--bg-surface)]/75 px-2 py-1 backdrop-blur-md">
          {STEP_LABELS.map((item) => {
            const active = step === item.step;
            const passed = step > item.step;
            return (
              <button
                key={item.step}
                type="button"
                onClick={() => setStep(item.step)}
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] transition-all ${
                  active
                    ? "bg-[var(--accent)] font-medium text-white shadow-[0_1px_4px_rgba(37,99,235,0.3)]"
                    : passed
                      ? "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span>{item.step}</span>
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        <div className="pi-no-drag flex items-center gap-1">
          <button
            type="button"
            data-testid="onboarding-skip-all"
            onClick={() => void onFinish()}
            className="mr-1 rounded-[7px] px-2.5 py-1 text-[12px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]/70 hover:text-[var(--text-primary)]"
          >
            跳过引导
          </button>
          {windowControls}
        </div>
      </header>

      {/* Main Step Content */}
      <main className="relative z-10 min-h-0 flex-1 overflow-hidden">
        {step === 1 && (
          <div className="flex h-full w-full flex-col items-center justify-center px-6 pb-12 text-center">
            <EulerLogo
              size={68}
              className="rounded-[18px] shadow-[0_18px_40px_rgba(15,23,42,0.18)]"
            />

            <h1
              data-testid="onboarding-welcome-title"
              className="m-0 mt-7 text-[36px] font-semibold tracking-[-0.03em] text-[var(--text-primary)] sm:text-[42px]"
            >
              欢迎使用 Euler
            </h1>

            <EulerIdentityFormula piVersion={piVersion} className="mt-2.5" />

            <p className="m-0 mt-1.5 max-w-[480px] text-[15px] leading-relaxed text-[var(--text-secondary)]">
              内置 Pi {piVersion} 内核的多智能体编程工作台。只需两步完成模型连接与历史数据导入，即可开始高效开发。
            </p>

            <div className="mt-9 flex items-center gap-3">
              <button
                type="button"
                data-testid="onboarding-welcome-next"
                onClick={() => setStep(2)}
                className="group inline-flex h-11 items-center gap-2 rounded-[12px] bg-[var(--accent)] px-7 text-[14.5px] font-medium text-white shadow-[0_10px_28px_rgba(37,99,235,0.28)] transition-all hover:-translate-y-0.5 hover:bg-[var(--accent-hover)] hover:shadow-[0_14px_34px_rgba(37,99,235,0.34)]"
              >
                <span>下一步</span>
                <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
              </button>
            </div>
          </div>
        )}

        {step === 2 && (
          <ModelSetupStep
            models={models}
            activeModel={activeModel}
            defaultContextWindow={defaultContextWindow}
            onRefreshBootstrap={onRefreshBootstrap}
            onSelectDefaultModel={onSelectDefaultModel}
            onBack={() => setStep(1)}
            onNext={() => setStep(3)}
            onSkip={() => setStep(3)}
          />
        )}

        {step === 3 && (
          <MigrationStep
            onBack={() => setStep(2)}
            onComplete={onFinish}
            onSkip={onFinish}
          />
        )}
      </main>
    </div>
  );
}
