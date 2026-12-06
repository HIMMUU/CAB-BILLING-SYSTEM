"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AuthService = void 0;
const common_1 = require("@nestjs/common");
const jwt_1 = require("@nestjs/jwt");
const prisma_service_1 = require("../prisma/prisma.service");
const bcrypt = __importStar(require("bcryptjs"));
const SESSION_DURATION_SECONDS = 7 * 24 * 60 * 60;
let AuthService = class AuthService {
    constructor(prisma, jwtService) {
        this.prisma = prisma;
        this.jwtService = jwtService;
    }
    async register(dto) {
        const tenantCount = await this.prisma.tenant.count();
        if (tenantCount >= 100) {
            throw new common_1.BadRequestException('SaaS instance has reached its limit of 100 tenants.');
        }
        const existingUser = await this.prisma.user.findFirst({
            where: {
                email: {
                    equals: dto.email,
                    mode: 'insensitive',
                },
            },
        });
        if (existingUser) {
            throw new common_1.ConflictException('A user with this email address already exists.');
        }
        const passwordHash = await bcrypt.hash(dto.password, 10);
        const slug = dto.companyName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/(^-|-$)/g, '') +
            '-' +
            Math.floor(1000 + Math.random() * 9000);
        const result = await this.prisma.$transaction(async (tx) => {
            const tenant = await tx.tenant.create({
                data: {
                    name: dto.companyName,
                    slug,
                    companyEmail: dto.companyEmail,
                    companyPhone: dto.companyPhone,
                    companyAddress: dto.companyAddress || '',
                    companyGst: dto.companyGst || null,
                    subscriptionPlan: dto.subscriptionPlan || 'Starter',
                    sacNo: '9966',
                    serviceCategory: 'Rent-A-Cab',
                    status: 'ACTIVE',
                },
            });
            await tx.taxConfiguration.create({
                data: {
                    tenantId: tenant.id,
                    taxName: 'GST (Local Cabs)',
                    cgst: 2.5,
                    sgst: 2.5,
                    igst: 5.0,
                    isActive: true,
                    effectiveFrom: new Date(),
                },
            });
            const user = await tx.user.create({
                data: {
                    tenantId: tenant.id,
                    email: dto.email.toLowerCase(),
                    passwordHash,
                    firstName: dto.firstName,
                    lastName: dto.lastName,
                    role: 'OPERATOR_ADMIN',
                    status: 'ACTIVE',
                },
                include: {
                    tenant: true,
                },
            });
            return user;
        });
        return this.generateTokensAndUser(result);
    }
    async login(dto) {
        const user = await this.prisma.user.findFirst({
            where: {
                email: {
                    equals: dto.email,
                    mode: 'insensitive',
                },
            },
            include: {
                tenant: true,
            },
        });
        if (!user) {
            throw new common_1.UnauthorizedException('Invalid email or password');
        }
        if (user.status !== 'ACTIVE') {
            throw new common_1.UnauthorizedException(`User account is ${user.status.toLowerCase()}`);
        }
        const isPasswordValid = await bcrypt.compare(dto.password, user.passwordHash);
        if (!isPasswordValid) {
            throw new common_1.UnauthorizedException('Invalid email or password');
        }
        return this.generateTokensAndUser(user);
    }
    async refresh(refreshToken) {
        try {
            const payload = this.jwtService.verify(refreshToken);
            if (payload.type !== 'refresh') {
                throw new common_1.UnauthorizedException('Invalid token type');
            }
            const sessionExpiresAt = typeof payload.sessionExpiresAt === 'number'
                ? payload.sessionExpiresAt
                : typeof payload.exp === 'number'
                    ? payload.exp * 1000
                    : null;
            if (sessionExpiresAt === null || sessionExpiresAt <= Date.now()) {
                throw new common_1.UnauthorizedException('Session has expired');
            }
            const user = await this.prisma.user.findUnique({
                where: { id: payload.sub },
                include: {
                    tenant: true,
                },
            });
            if (!user || user.status !== 'ACTIVE') {
                throw new common_1.UnauthorizedException('User no longer exists or is inactive');
            }
            return this.generateTokensAndUser(user, sessionExpiresAt);
        }
        catch (e) {
            throw new common_1.UnauthorizedException('Invalid or expired refresh token');
        }
    }
    generateTokensAndUser(user, sessionExpiresAt = Date.now() + SESSION_DURATION_SECONDS * 1000) {
        const expiresIn = Math.floor((sessionExpiresAt - Date.now()) / 1000);
        if (expiresIn <= 0) {
            throw new common_1.UnauthorizedException('Session has expired');
        }
        const accessPayload = {
            sub: user.id,
            userId: user.id,
            email: user.email,
            role: user.role,
            tenantId: user.tenantId,
            type: 'access',
            sessionExpiresAt,
        };
        const refreshPayload = {
            sub: user.id,
            email: user.email,
            type: 'refresh',
            sessionExpiresAt,
        };
        const accessToken = this.jwtService.sign(accessPayload, { expiresIn });
        const refreshToken = this.jwtService.sign(refreshPayload, { expiresIn });
        return {
            accessToken,
            refreshToken,
            expiresIn,
            user: {
                id: user.id,
                firstName: user.firstName,
                lastName: user.lastName,
                email: user.email,
                role: user.role,
                tenantId: user.tenantId,
                tenantName: user.tenant?.name || null,
            },
        };
    }
};
exports.AuthService = AuthService;
exports.AuthService = AuthService = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [prisma_service_1.PrismaService,
        jwt_1.JwtService])
], AuthService);
//# sourceMappingURL=auth.service.js.map