import { deploy } from "./api/pages/deploy"
import { fetchResult } from "./cfetch/index"
import { saveToConfigCache } from "./config-cache";
import { createAlias } from "./core/create-command";
import { diagnoseStartupError } from "./utils/friendly-validator-errors";


import {
	MAX_DEPLOYMENT_STATUS_ATTEMPTS,
	PAGES_CONFIG_CACHE_FILENAME,
} from "./pages/constants";
import { getPagesProjectRoot, getPagesTmpDir } from "./pages/utils";

import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
	COMPLIANCE_REGION_CONFIG_PUBLIC,
	FatalError,
	ParseError,
	UserError,
} from "@cloudflare/workers-utils";
import type {
	Deployment,
	DeploymentStage,
	UnifiedDeploymentLogMessages,
} from "@cloudflare/types";

export const pagesDeploymentCreateCommand = createAlias({
	aliasOf: "wrangler pages deploy",
});

export const pagesPublishCommand = createAlias({
	aliasOf: "wrangler pages deploy",
	metadata: {
		deprecated: true,
		hidden: true,
	},
});



type DeployParams = {
	directory: string,
	apiToken: string,
	projectName: string,
	accountId: string,
	branch: string,
	productionBranch: string
}

async function deployPages({
	directory,
	projectName,
	accountId,
	branch,
	productionBranch
}: DeployParams) {
	console.warn("API key must be set in .env file")

	if (!directory) {
		throw Error("Must specify a directory of assets to deploy.")
	}


	let isExistingProject = true

	if (projectName) {
		try {
			await fetchResult(
				COMPLIANCE_REGION_CONFIG_PUBLIC,
				`/accounts/${accountId}/pages/projects/${projectName}`
			)
		} catch (err) {
			// code `8000007` corresponds to project not found
			if ((err as { code: number }).code !== 8000007) {
				throw err;
			} else {
				console.log("project does not exist")
				isExistingProject = false;
			}
		}

		if (!isExistingProject) {
			console.log("creating project")
			await fetchResult(
				COMPLIANCE_REGION_CONFIG_PUBLIC,
				`/accounts/${accountId}/pages/projects`,
				{
					method: "POST",
					body: JSON.stringify({
						name: projectName,
						production_branch: productionBranch
					})
				}
			)
			saveToConfigCache(PAGES_CONFIG_CACHE_FILENAME, {
				account_id: accountId,
				project_name: projectName
			})
			console.log("created project")
		}
	} else {
		throw new Error("Must specify a project name.")
	}

	console.log("Deploying")

	const { deploymentResponse, formData } = await deploy({
		directory,
		accountId,
		projectName,
		branch,
		sourceMaps: false
	})

	saveToConfigCache(PAGES_CONFIG_CACHE_FILENAME, {
		account_id: accountId,
		project_name: projectName
	})


	let latestDeploymentStage: DeploymentStage | undefined
	let alias: string | undefined
	let attempts = 0


	while (
		attempts < MAX_DEPLOYMENT_STATUS_ATTEMPTS &&
		latestDeploymentStage?.name !== "deploy" &&
		latestDeploymentStage?.status !== "success" &&
		latestDeploymentStage?.status !== "failure"
	) {
		try {
			/*
			 * Exponential backoff
			 * On every retry, exponentially increase the wait time: 1 second, then
			 * 2s, then 4s, then 8s, etc.
			 */
			await new Promise((resolvePromise) => {
				const delay = Math.pow(2, attempts++) * 1000
				if(delay > 2000) {
					console.log(`Waiting ${delay}ms before retrying deploy`)
				}

				setTimeout(resolvePromise, delay)
			});

			console.log(
				`attempt #${attempts}: Attempting to fetch status for deployment with id "${deploymentResponse.id}" ...`
			);

			const deployment = await fetchResult<Deployment>(
				COMPLIANCE_REGION_CONFIG_PUBLIC,
				`/accounts/${accountId}/pages/projects/${projectName}/deployments/${deploymentResponse.id}`
			);
			latestDeploymentStage = deployment.latest_stage;
			// Aliases is an array but will only ever return one pages.dev
			// If preview, this will return a branch alias. If production, this will return custom domains
			alias = (deployment.aliases?.filter((a) => a.endsWith(".pages.dev")) ??
				[])[0];
		} catch (err) {
			// don't retry if API call retruned an error
			console.log(
				`Attempt to get deployment status for deployment with id "${deploymentResponse.id}" failed: ${err}`
			);
		}
	}

	if (
		latestDeploymentStage?.name === "deploy" &&
		latestDeploymentStage?.status === "success"
	) {
		console.log(
			`Deployment complete! Take a peek over at ${deploymentResponse && deploymentResponse.url}` +
			(alias ? `\nDeployment alias URL: ${alias}` : "")
		);
	} else if (
		latestDeploymentStage?.name === "deploy" &&
		latestDeploymentStage?.status === "failure"
	) {
		// get persistent logs so we can show users the failure message
		const logs = await fetchResult<UnifiedDeploymentLogMessages>(
			COMPLIANCE_REGION_CONFIG_PUBLIC,
			`/accounts/${accountId}/pages/projects/${projectName}/deployments/${deploymentResponse.id}/history/logs?size=10000000`
		);
		// last log entry will be the most relevant for Direct Uploads
		const failureMessage = logs.data[logs.total - 1].line
			.replace("Error:", "")
			.trim();

		if (failureMessage.includes("Script startup exceeded CPU time limit")) {
			const startupError = new ParseError({ text: failureMessage });
			Object.assign(startupError, { code: 10021 }); // Startup error code
			const workerBundle = formData && formData.get("_worker.bundle") as File;
			const filePath = path.join(getPagesTmpDir(), "_worker.bundle");
			await writeFile(filePath, workerBundle.stream());
			throw new UserError(
				await diagnoseStartupError(
					startupError,
					filePath,
					getPagesProjectRoot()
				)
			);
		}

		throw new FatalError(
			`Deployment failed!
	${failureMessage}`,
			1
		);
	} else {
		console.log(
			`Deployment complete! However, we couldn't ascertain the final status of your deployment.\n\n` +
			`Visit your deployment at ${deploymentResponse.url}\n` +
			`Check the deployment details on the Cloudflare dashboard: https://dash.cloudflare.com/${accountId}/pages/view/${projectName}/${deploymentResponse.id}`
		);
	}
}

export {
	deployPages
}